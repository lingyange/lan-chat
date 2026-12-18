# 局域网 P2P 聊天室增强：在线人数汇总 / emoji 表情库 / 收藏夹 / 渲染去重 设计

> 日期：2026-09-01
> 背景：在已实现的局域网 P2P 分布式聊天室（`lan-p2p-chat`）基础上增加四个功能，并修复"断线重连后本人消息渲染两次"的缺陷。项目根：`/Users/ex-hujinxing808/Documents/study/lan-p2p-chat`。

## 1. 背景与目标

现有系统：每个 Node 进程 = WS 服务器（服务浏览器和邻居）+ 邻居 WS 客户端 + HTTP 静态服务，按 `config/nodes.json` 全互联网状拓扑。消息带 `id/ttl/path` 经 seen、TTL、path 三重机制去重防环。历史写入 `data/history-<nodeId>.json`。

本设计新增/修复：

1. **修复**：断线重连后本人发送的消息渲染两次。
2. **新增**：聊天记录保存在每人项目的 `data` 目录（现状已满足，确认无需新增）。
3. **新增**：显示全网在线人数（各节点本地数 + 广播汇总收敛）。
4. **新增**：emoji 表情库（输入框按钮 + 弹格）。
5. **新增**：收藏夹（存 `data` 目录，消息旁收藏按钮 + 收藏面板）。

## 2. 关键决策总结

| 需求 | 已确认决策 |
|------|-----------|
| 在线人数 | 全网总人数（单聊天室模型），各节点本地数经 relay 广播汇总，全网收敛一致 |
| 聊天记录 | 沿用现状 `history.js` 写 `data/history-<nodeId>.json`，无需改动 |
| 收藏夹位置 | 存项目 `data` 目录（非 localStorage、非同步全网） |
| 收藏内容 | 存完整消息对象（nick/text/ts/id 等），按 id 去重 |
| 收藏夹交互 | 消息旁收藏按钮 + 顶部收藏面板，支持取消 |
| emoji 交互 | 输入框旁 😊 按钮 + 弹出面板，点击 emoji 插入光标处 |

## 3. 模块与文件变更

### 服务端
- **修改** `src/message.js`：新增 `COUNT_BROADCAST` 控制帧校验。新增 `isValidCountBroadcast(m)`；为 chat 文本允许 emoji（emoji 是 UTF-8 字符，`isValidChat` 的 `text.length > 0` 不受影响，无需改）。
- **修改** `src/relay.js`：对 `kind === "count"` 的控制帧，**不**分发给浏览器（跳过 `forwardGeneralToBrowser` 的聊天分支），只去重 + 防环 + 继续转发邻居 + 走一个专用的 count 回调 `onCount`。即 `createRelay` 新增依赖 `onCount`.
- **修改** `src/node.js`：
  - **渲染去重修复（关键）**：`browserSockets` 改为按浏览器 `clientId`（由前端 `hello` 携带）+ `nick` 作为键的 `Map`；新 socket 加入时，若同键已存在则先移除旧 socket，确保每浏览器只保留一个活跃 socket。
  - `forwardToBrowser` 里对普通聊天 `count` 帧做区分，仅计数，不推送浏览器 `chat`。
  - 新增在线汇总逻辑：每 2s（`OFFLINE_TIME`=5000ms）用自己的本地 `browserSockets.size` 生成 `kind:"count"` 广播帧，经 relay 广播；维护 `Map<nodeId,{count,ts}>`，收到 count 帧时更新；清掉超过 5s 未更新的条目；向本地浏览器发 `{type:"online", total}`（合计）。
  - 新增收藏处理：WS 消息 `favorite_add` / `favorite_remove` / `favorite_list`，读写 `favorites`。
- **新增** `src/favorites.js`：`createFavorites({dataDir})`，文件 `data/favorites-<nodeId>.json`（与 history 同风格），接口 `add(msg)`（按 `id` 去重，立即持久化）、`remove(id)`、`list()`。新增单测 `src/favorites.test.js`。
- **测试** `src/message.test.js` 增加 `isValidCountBroadcast` 用例；`src/relay.test.js` 增加 count 帧不分发浏览器的用例；`src/node.integration.test.js` 增加「在线人数汇总」场景与收藏端到端。

### 服务端协议扩展
- 广播帧新增 `kind`：普通聊天缺席 `kind`（或 `kind:"chat"`）；在线计数帧 `kind:"count"`。
- 计数帧：`{type:"broadcast", kind:"count", src:<nodeId>, count:<number>, id, ts, ttl, path}`。
- 前端在线事件：`{type:"online", total:<number>}`（服务器发给浏览器）。
- 收藏 WS 请求→响应：
  - 浏览器→服务端 `{type:"favorite_add", msg}<完整消息对象>`
  - 浏览器→服务端 `{type:"favorite_remove", id}`
  - 浏览器→服务端 `{type:"favorite_list"}`
  - 服务端→浏览器 `{type:"favorites", list:[...]}`（响应 favorite_list / add / remove 后的列表）。

### 前端
- **public/index.html**：输入框旁加 😊 按钮；顶部工具栏加「在线 X 人」显示；加「收藏」按钮用于展开/收起收藏面板；消息区容器保持不变。
- **public/client.js**：
  - 断线重连：`connected()` 保留单 `ws` 引用，重连前先 `ws.close()` 旧句柄；`seen` 去重在所有渲染（history / chat / 乐观）前统一过滤。
  - 乐观渲染策略：**恢复乐观本地渲染**但仍保证不重复——`send()` 时以**本次本地消息生成稳定 key**（如 `local-<seq>`）入 `seen`；服务器回包用服务器分配的真实 id 又 render 一条？会重复。因此修复以「服务端唯一活跃 socket + 前端每渲染路径统一 seen 过滤」为基座；乐观层放第一条，服务器回包若 id 已存在于 seen 则不再重复。
  - 处理 `online` 事件更新人数显示。
  - emoji 面板：😊 按钮点击弹格（固定 32 个常用 emoji）；点击用 `input.setRangeText` 插入光标处并聚焦。
  - 收藏：每条消息渲染时加 ☆/★按钮；点收藏 → 发送 `favorite_add`（含完整消息）；点取消 → `favorite_remove`；开收藏面板 → 请求 `favorite_list`，渲染列表，支持取消。

## 4. 数据流

**在线人数**：每节点定时广播自身 `browserSockets.size` → relay 去重防环转发全网 → 各节点更新 count 表 → 汇总向本地浏览器发 `online` → UI 显示「在线 N 人」。节点掉线（5s 无更新）条目被剔除，计数自动下降。

**收藏**：浏览器点☆ → `favorite_add`（含完整聊天消息）→ 服务端 `favorites.add()` 持久化到 `data/favorites-<nodeId>.json` → 回发 `favorites` 列表 → 前端收藏面板显示。点取消 → `favorite_remove` → `remove(id)` → 回发新列表。

**重复渲染修复**：浏览器重连时旧 socket 先被 close；服务端 `browserSockets` 按 clientId 键，新连接替换旧连接，保证一次消息只会推给每个浏览器唯一 socket；前端所有渲染路径汇到统一 `render()`，`seen` 去重兜底。

## 5. 测试计划

- `src/message.test.js`：新增 `isValidCountBroadcast` 合法/非法用例。
- `src/relay.test.js`：新增「count 帧分发到 onCount 但不触发浏览器聊天」用例。
- `src/favorites.test.js`：add/去重/remove/list 与持久化（跨实例读回）。
- `src/node.integration.test.js`：新增两节点场景——在线人数汇总收敛（或至少 A 收到来自 B 的 count 帧）；end to end 收藏 add→list 回显。

## 6. 范围与不在范围

**范围内**：以上 4+1 功能实现与回归（含历史已跑通的部分）。测试用现有 `node --test "src/**/*.test.js"`。

**明确不做**：多房间、在线状态精确实时推送（仅此 2s 级汇总）、收藏全网同步、消息编辑/撤回、图片文件传输。

## 7. 兼容性

- `isValidBroadcast` 保持对无 `kind` 旧帧合法（向后兼容）。
- 历史/协议旧版本节点不以形字段的暂不兼容；本仓库内一起升级，可接受。
- Node ≥22、`ws`^8、`node:test` 不变。