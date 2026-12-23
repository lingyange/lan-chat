# 私聊协议可行性 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 验证浏览器能否在无外网、无 Matrix 服务器的实验环境首发、恢复并解密附件。

**Architecture:** `scripts/browser-dm.mjs` 复用 `scripts/browser-chat.mjs` 的 `devtools`。独立浏览器存储和临时测试设备，模拟目录响应，不改线上协议。

**Tech Stack:** Node 24、Chrome、@matrix-org/matrix-sdk-crypto-wasm 19.3.1。

## Global Constraints

只绑定回环地址，合成内容，不输出密钥，不接入真实节点，不修改生产依赖。`DM_TMP` 指向独立空临时目录。

### 1. 异步首发和恢复

- [x] `npm install --registry=https://registry.npmjs.org --prefix "$DM_TMP" --ignore-scripts --no-audit --no-fund --save-exact @matrix-org/matrix-sdk-crypto-wasm@19.3.1`，核对版本、许可证和声明。
- [x] `node scripts/browser-dm.mjs "$DM_TMP"`：先不提供一次性公钥，确认首发不能建立会话。
- [x] 用 `OlmMachine.outgoingRequests()` 的合成公钥响应 `getMissingSessions`，确认接收方关闭时可加密；重启后验证 `receiveSyncChanges` 和附件字节，错误设备不得解密。
- [x] 复核实验边界、回归和部署条件，记录是否可进入设备授权阶段。

## 2026-12-22 实验结论

Node 24.20.0、Chrome 独立临时配置、回环 HTTP 安全上下文。本地提供 JS 与 WASM，不连接 Matrix 服务器。首次缺少一次性公钥时报 `encryption failed because the device does not have a valid Olm session with us`，保留为负例。提供收件方预发布的一份签名公钥后，收件浏览器关闭时可首发；第三台设备必须产生 `UTDToDeviceEvent`，原设备重启后恢复合成正文及 4 字节二进制样本。样本只验证附件 API，不代表大文件传输。测试口令、目录及回执模拟不得照搬到生产。

[官方包](https://www.npmjs.com/package/@matrix-org/matrix-sdk-crypto-wasm/v/19.3.1) Apache-2.0，解包 6124932 字节。[底层 vodozemac 审查记录](https://docs.rs/crate/vodozemac/latest) 不代表整个 WASM 或本项目通过安全审计。[SDK 接口](https://matrix-org.github.io/matrix-sdk-crypto-wasm/) 提供状态机，应用仍需承担目录查询、领取、同步、投递。暂不引入中心服务，保留候选，未批准生产集成。

### 2. 单归属节点目录实验

- [x] `node --test scripts/dm-directory.test.mjs`：两个 worker 竞争最后一份公钥，仅一个成功；重新打开数据库并重复上传、换 ID 上传不能再次领取。独立连接在撤销提交后拒绝旧版本和同版本恢复。
- [x] `node scripts/browser-dm.mjs "$DM_TMP"`：先复现 `repeated first key from the same device`，再通过 `scripts/dm-directory.mjs` 原子领取，发送端只收到一份公钥。模拟不可达时等待，调用方显式重试。

仅测试单库，假定设备与版本已授权。未验证真实断网、丢响应、自动重连、撤销与领取同时竞争或多节点同步。已用公钥记录未设清理策略，不可直接用于生产。

### 3. 同一隔离页面的三台逻辑设备

- [x] `node scripts/browser-dm.mjs "$DM_TMP"`：SDK 二维码字节传递，取消、重新发起、确认、合并交叉签名、双向信任。模拟目录须合并设备自签名与交叉签名，不得替换原记录。
- [x] 合成发送方固定首次带外确认的身份，按 SDK 设备列表和所有者签名筛选。配对前、配对后、目录移除后分别发送；重试只复用原密文并剔除已移除设备。副设备只能读取中间一条。
- [x] 模拟接收端拒绝过期和重复配对请求；已知身份变更后新发和重试均停发，恢复旧身份不能自动解除锁定。合成目录低版本和同版本冲突均拒绝，重启 Chrome 后 IndexedDB 保留版本及锁定，未锁定对照记录可通过检查。
- [ ] 验证目录来源、有效期和重新核验流程。当前版本号及首次指纹由实验提供，重启只检验目录检查，不代表恢复了完整发送端会话。

仅在内存模拟目录更新和重试，非真实摄像头、跨设备服务、持久队列或历史同步。尚未验证可信 HTTPS 页面分发、移动浏览器、真实跨节点和大附件；若必须依赖中心服务，按设计暂停复核。
