# Topology and Chat UI Implementation Plan

**Goal:** 先建立四种拓扑的基线，后验证聊天界面改版。

**Architecture:** 扩展已有隔离 CDP 脚本，保持测试与生产分离。界面使用原生 HTML、CSS Grid 和媒体查询。

**Tech Stack:** Node 24、node:test、Chrome。

## Global Constraints

仅回环和临时数据，不新增依赖，不启动长测，不提交推送。保留已有未提交工作及所有默认测试入口。

### Task 1: 四拓扑短测

- [ ] 按 `docs/superpowers/specs/2026-12-21-topology-benchmark-design.md` 先写 `src/topology.test.js`，`node --test src/topology.test.js` 验证缺少实现后，再在 `scripts/topology.mjs` 和 `scripts/browser-chat.mjs` 实现。分位数断言 `assert.equal(sorted[Math.ceil(0.95 * 100) - 1], 95)`（输入 1 至 100），并验证重复、漏收、边集、吞吐。
- [ ] `node scripts/browser-chat.mjs --topology` 核对 4 组各 100 条和 400 次接收；独立审查，记录基线。

### Task 2: 聊天界面与比较

- [ ] `scripts/browser-chat.mjs` 用 CDP `Emulation.setDeviceMetricsOverride` 检查桌面频道列和移动端 `document.documentElement.scrollWidth <= innerWidth`，改版前先验证失败。
- [ ] `public/index.html`、`public/style.css` 调整频道侧栏、气泡、工具栏和输入区；窄屏改为横向频道条，保留功能入口、原选择器、配色偏好、滚动锚点和隐私语义。
- [ ] `node scripts/browser-chat.mjs`、追加 `--topology` 和 `--soak --short` 分开运行，核对 UI 和同负载结果。`env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test --test-reporter=dot --test-concurrency=3 "src/**/*.test.js"` 及添加 `STORAGE_PASSPHRASE=test-only` 各跑一次，独立复核，记录限制。
