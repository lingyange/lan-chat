# 文件 / 图片持久化（7 天保留）设计

日期：2026-09-02
范围：后端存储 + HTTP 服务 + 聊天历史回显 + 前端稳定 URL 渲染 + 7 天自动清理。

## 目标
图片与文件从「纯内存、刷新即失」改为可持久化：发送方与接收方都存入磁盘，聊天历史里显示文件条目（可再次点开渲染/下载），新加入的浏览器能拉到历史文件。文件与图片仅在本地保留 7 天，7 天后从历史记录与磁盘清理；用户手动移出到其他目录的文件不被清理。

## 决策
1. **落盘位置**：`<dataDir>/files/<fileId>`。fileId 天然唯一（含节点前缀 + 随机），无碰撞。
2. **保留期**：7 天（`FILE_TTL_MS = 7*24*3600*1000`）。文件实体的 mtime 超过 7 天即清理。
3. **清理时机**：开启一个每日（或周期）清理任务，扫描 `dataDir/files/`，删除 mtime 超过 7 天的文件；同时从聊天历史删除对应的 file 条目。
   - 用户手动移出到其他目录的文件：其 fileId 不在历史 TTL 清理范围，且历史条目已删 → 不误删用户文件（删除只针对 `dataDir/files/` 内的实体）。
4. **历史回显**：接收方组装完文件后 `history.append` 一条 `{ type:"file", id, fileId, name, mime, size, clientId, nick, channel, storedAt }`；历史加载 / 新浏览器加入时返回这些条目，浏览器用稳定 URL 渲染。
5. **HTTP 稳定 URL**：新增路由 `/file/<fileId>` 从 `<dataDir>/files/<fileId>` 流式返回（带正确 MIME / Content-Disposition）。文件消息不再整体把 `data` 塞进 JSON，而是传 `url`/`fileId`。
6. **源节点落盘**：源节点收到浏览器分片组装完整后，把拼接 Buffer 写盘 `<dataDir>/files/<fileId>`，保证源节点重启后仍能补发。

## 数据流（改造后）
- **接收链路**：`file.dispatcher.part` 组装完整 → `readyCb(meta, buffer)` → 写盘 → `history.append(file条目)` → 给本节点浏览器发 `{type:"file", fileId, name, mime, size, clientId, nick, channel, url:"/file/..."}`。
- **发送链路**：浏览器分片 → 源节点 `sourceParts` 缓存，当 parts 数==chunks 时拼 Buffer 写盘。
- **历史**：`history.list(channel)` 返回含 file 条目；清理任务删过期 file 条目。
- **前端**：`m.type==="file"` 用 `img.src = m.url`（图片）或 `<a href=m.url download=m.name>`（文件）；点开用稳定 URL，不受 objectURL 释放影响。

## 边界
- 同一 file 的重复接收：`history.append` 已按 id 去重。
- MAX_FILE_SIZE=50MB 仍生效。
- 清理不误删目录外文件；文件实体只按 mtime 清理。