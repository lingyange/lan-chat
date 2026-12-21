# Shared Channel Protocol Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 浏览器与节点共享默认频道和严格的频道名校验。

**Architecture:** 用普通脚本暴露冻结接口，节点副作用导入并重导出。浏览器使用同一接口，不改变各入口回退条件。

**Tech Stack:** Node 24、node:test、原生浏览器 JS、隔离 Chrome。

## Global Constraints

不引入依赖、构建步骤或新协议帧。不改变存储键、授权、私人隔离和重连。不接触真实数据、mock gateway 目录，不提交推送。依据 `docs/superpowers/specs/2026-12-21-shared-channel-protocol-design.md`。

---

### Task 1: 共享频道定义与两端接入

**Files:** 新增 `public/protocol.js`，修改 `src/message.js`、`public/index.html`、`public/client.js`；测试 `src/message.test.js`、`scripts/browser-chat.mjs`。

**Interfaces:** `globalThis.LanChatProtocol` 提供 `DEFAULT_CHANNEL: string`、`CHANNEL_RE: RegExp`、`isValidChannel(value): boolean`，节点维持同名导出。

- [x] 在 `src/message.test.js` 增加测试，直接从 `./message.js` 导入 CHANNEL_RE，执行 `node --test --test-name-pattern='共享频道' src/message.test.js` 预期缺少共享接口失败。

```js
test('共享频道规则', () => {
  const api = globalThis.LanChatProtocol;
  assert.ok(api);
  assert.ok(Object.isFrozen(api));
  assert.equal(api.DEFAULT_CHANNEL, 'general');
  assert.equal(DEFAULT_CHANNEL, api.DEFAULT_CHANNEL);
  assert.equal(CHANNEL_RE, api.CHANNEL_RE);
  assert.equal(isValidChannel, api.isValidChannel);
  for (const v of ['a','123','项目-1_v2','一','\u9fa5','a'.repeat(32)]) assert.equal(api.isValidChannel(v), true);
  for (const v of ['', 'a'.repeat(33),'\u4dff','\u9fa6',' a','!',123,null,['abc']]) assert.equal(api.isValidChannel(v), false);
});
```

- [x] 在 Chrome 脚本最后一个 IndexedDB 断言组后追加实际切换断言，沿用前面的重连用例。比较切换帧数；加入默认频道与接口检查。

```js
assert(await reader.evaluate(`currentChannel === 'general' && LanChatProtocol.DEFAULT_CHANNEL === currentChannel`));
const switches = () => reader.frames().filter(m => m.type === 'switch_channel').length;
const before = switches();
await reader.evaluate(`switchChannel('123','private')`);
assert(await reader.evaluate(`chanKey() === 'priv:123' && !switching`));
await reader.evaluate(`switchChannel(123,'public')`);
assert(await reader.evaluate(`chanKey() === 'priv:123'`));
assert.equal(switches(), before);
await reader.evaluate(`switchChannel('123','public')`);
await until('public switch', () => switches() === before + 1);
assert(await reader.evaluate(`chanKey() === '123'`));
```

- [x] 将 `src/message.js` 的三个定义原样移入 `public/protocol.js` 的闭包，移除内部 export，结尾 `globalThis.LanChatProtocol = Object.freeze({ DEFAULT_CHANNEL, CHANNEL_RE, isValidChannel });`。节点保留 TTL_DEFAULT、MAX_TEXT、normalizeChannel，以如下语句替换移出的定义：

```js
import '../public/protocol.js';
export const { DEFAULT_CHANNEL, CHANNEL_RE, isValidChannel } = globalThis.LanChatProtocol;
```

- [x] `public/index.html` 将客户端脚本替换为依次加载 `protocol.js` 和 `client.js?v=3` 的普通脚本。`public/client.js` 顶部 `const { DEFAULT_CHANNEL, isValidChannel } = globalThis.LanChatProtocol;`，仅把 general 字符串字面量替换为 DEFAULT_CHANNEL；切换入口 `if (!isValidChannel(c)) return;`，新建入口 `if (!isValidChannel(name))` 保留原错误分支。
- [x] 同步 `src/channel.isolation.test.js` 的 VM 加载顺序，运行 `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test --test-reporter=dot src/message.test.js src/channel.isolation.test.js`，120/120，独立复核通过。
- [x] 主控串行运行 `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test --test-reporter=dot --test-concurrency=3 "src/**/*.test.js"`、同命令加 `STORAGE_PASSPHRASE=test-only`、`node scripts/browser-chat.mjs`，另运行 `git diff --check`，全部通过，结果写入 `.superpowers/sdd/progress.md`。
