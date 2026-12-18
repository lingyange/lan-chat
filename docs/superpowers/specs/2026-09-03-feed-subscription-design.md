# 频道数据订阅（Feed Subscription）设计

## 背景与目标

在现有 LAN P2P 聊天上，让用户能在特定频道对**新闻 / 股票市场 / IT 技术新闻**发起订阅：
- 新闻类订阅：定时不定时推送最新条目。
- 股票类订阅：关注具体某只股票的实时行情。

**核心定位**：订阅只是"声明"，投递仍是**频道广播 + 双向去重**，复用现有 relay 的 dedup/ttl/path 与频道机制；仅在网关节点增加一个联网拉取器把外部数据"织"进对应频道。

## 已确认的关键决策（澄清所得）

1. **数据源方式**：单节点（网关）联网拉取后，用现有 relay 广播进频道；其余节点保持离线也能收到。
2. **订阅触发**：浏览器用户在特定频道发起真实订阅协议帧（非网关静态配置）。
3. **投递目标**：频道内广播；网关先做一次去重，浏览器本地按订阅语义二次去重。
4. **外部源选型**：免费公开接口 + RSS（无 key），网关节点可用配置切换，保留 mock fallback 便于测试。

## 架构与组件

```
浏览器A(订阅方) --WS--> node(网关者 G)         浏览器B(订阅方) --WS--> node(接收者 R)
        |  feed-subscribe(广播)                        ^
        |                                             |  forwardToBrowser(feed-*)
        v                                             |
 relay(G) 登记 feedSubs  -> 定时拉取外部源          节点R relay.incoming(feed-*)->forwardToBrowser
        |  feed-news / feed-quote (广播, 带 hash 去重) ──┐
        └─────────────────────────────────────────────┘
              （广播经 relay 到达所有邻居/浏览器）
```

- **网关节点 G**：配置 `feed: { gateway: true, sources: {...} }`；维护订阅登记表；定时拉取；结构化后广播 `feed-*`。
- **普通节点 R**：只需透传转发（走 relay 通用广播 + `forwardToBrowser`）即可，不用联网也能收发。
- **浏览器**：发起订阅/取消；本地维护已订阅集合；按当前频道 + 订阅 topic 过滤展示，去重。节点是否扮演网关由配置 `feed.gateway` 决定（默认 false，普通节点）。

## 具体设计

### 1. 协议帧（新增 4 类 `kind`，type 均为 `broadcast`）

| kind | 方向 | 载荷字段 |
|---|---|---|
| `feed-subscribe` | 浏览器→频道 | `channel, type: 'news'\|'stock', topic`（news.topic 如 `IT`/`财经`；stock.topic 为代码如 `600519`） |
| `feed-unsubscribe` | 浏览器→频道 | `channel, type, topic` |
| `feed-news` | 网关→频道 | `channel, topic, item:{title, link, pubDate, hash}`（hash 网关去重：title+link） |
| `feed-quote` | 网关→频道 | `channel, ticker, quote:{price, chg, pct, ts}`（ts 为时间戳，用于刷新覆盖） |

- 全部复用 `type:"broadcast"`，走现有 relay 通用广播（防环/TTL/邻居转发/游标去重）。
- `message.js` 新增校验：`isValidFeedSubscribe` / `isValidFeedUnsubscribe` / `isValidFeedNews` / `isValidFeedQuote`（沿用 `channel-interest` 校验风格，非法即拒）。
- `relay.js` 最小改动：显式分发 `feed-subscribe`→`onFeedSubscribe`、`feed-unsubscribe`→`onFeedUnsubscribe`；`feed-news`/`feed-quote` 不新增 handler，靠现有 `forwardToBrowser` 兜底透传给浏览器。

### 2. 网关订阅登记（node.js）

- 节点级数据结构：`feedSubs: Map<channel, Map<type, Set<topic>>>`。
- 收到 `feed-subscribe`（来自浏览器，通过 relay handler）：登记 `feedSubs`，并向该浏览器回 `feed-subscribed` 确认。
- 收到 `feed-unsubscribe`：移除登记。
- 登记只在**本节点**维护（每个节点登记自己的浏览器订阅；网关只关心自己频道订阅的 `topic` 集合以决定拉取）。

### 3. 网关拉取（node.js，新增 `feedTimer`）

- 周期：新闻 30s、行情 5s（可配置）。
- 每个周期：
  1. 汇总 `feedSubs` 中所有活跃 `(type, topic)`（去重）。
  2. 对每个（type, topic）调用对应 source 拉取。
  3. 对每个 `channel` 广播 `feed-news`/`feed-quote`，带 `hash` 实现**网关级去重**（只广播新条目/新行情快照）。
  4. 无真实源时 fallback 到 mock 源（返回固定结构化数据），保证离线/测试可用。
- 频道维度的广播：对登记过该 `(channel,topic)` 的每个 channel 复播。

数据源抽象（open close）：
```
sources.news(topic) -> Promise<[{title, link, pubDate}]>
sources.stock(topic) -> Promise<{price, chg, pct}>
```
默认实现：公开 RSS 解析 + 免费行情接口；同接口可用 `feed.mock=true` 切到 mock。

### 4. 浏览器展示

- 频道页新增「订阅新闻」「关注股票」入口（输入 topic 或快捷按钮）。
- 本地维护 `myFeeds: Set<type:topic>` 与 `channel` 绑定，发送 `feed-subscribe`/`feed-unsubscribe`。
- `feed-news`/`feed-quote` 到达时按当前 `channel`+`topic` 过滤，二次去重展示；新闻可入 history，行情易失不落盘。
- 独立区域展示，不侵入聊天气泡。

### 5. 错误处理与边界

- 订阅非法 topic/代码 → 校验拒绝。
- 网关拉取失败/超时 → 静默跳过本轮，不广播；下周期重试。
- 频道不存在 → subscribe 帧正常广播，网关不登记（因无该频道字节用户意愿）。
- 不改变 `/file/{fileId}` 与 `type:"file"` 契约；不引入第三方依赖。

### 6. 测试

- `message.test.js`：4 种 feed 帧校验（合法/非法）。
- `relay.test.js`：feed-* 广播/去重/forwardToBrowser 透传。
- `node.integration.test.js`：
  - 浏览器 A 在 proj 频道订阅 news.topic=IT → 网关(mock) → 浏览器 B（同 proj 频道）收到 `feed-news`。
  - 股票：订阅 `600519` → 收到 `feed-quote` 行情。
  - 双向去重：同条目重复只推一次；取消订阅后不再收到。

## 依赖与影响范围

- `src/message.js`：新增 4 校验器。
- `src/relay.js`：新增 2 个显式订阅 kind 分发回调 + forwardToBrowser 兜底（feed-news/quote 已兼容）。
- `src/node.js`：`feedSubs` 登记、`feedTimer` 拉取器、source 抽象 + mock。
- 前端（in-browser HTML/JS）：订阅 UI + 过滤展示。
- 测试：上述。

## 实施路径（依赖渐进，单向 commit）

1. **帧 + 校验**：message/relay 支持 feed-* 校验与广播（先无数据）。
2. **订阅登记 + 网关 mock 拉取**：浏览器→网关登记→mock 拉取→频道广播→对端浏览器收到，双向去重。
3. **接真实源**：RSS + 免费行情接入，保留 mock fallback。

## 明确不做（Out of scope）

- 不做按订阅者定向精确投递（保持频道广播模型）。
- 不做历史行情落盘（行情易失）。
- 不做多网关协同/全局调度。
- 不引入第三方依赖、不改 `/file` 与 `type:file` 契约、不改聊天气泡。