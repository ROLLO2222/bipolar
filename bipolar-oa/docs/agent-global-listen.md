# Agent 级全局监听与桌面端极简绑定架构文档

## 1. 概述
为了解决岗位专职 Agent（如「自动出图」「部署更新」）跨多项目接活以及桌面端重复配置工作目录与单项目绑定的痛点，系统采用 **Agent 级全局监听（方案 B）**：
- **1 个岗位 Agent = 1 条全局长连接（`GET /listen-agent/:key`）**：覆盖当前全部已授权项目及未来新建授权项目，0 延迟秒级唤醒；
- **桌面端 2 步极简绑定**：① 验证 OA 令牌自动识别岗位身份（名称、部门、职责、授权项目数） → ② 直接点选本机已有 Session 自动带出 `cwd`，无需手动选目录或死绑单一项目；单项目限定、新建空白会话（含 `agy`/`pi`）与超时等收进折叠「高级选项」。

## 2. `bipolar-oa` 服务端契约
- **数据表**（Schema v5，`src/server/db.ts`）：新增 `agent_listeners(token_id PK, agent_id, session_name, role, listen_key UNIQUE, listen_key_expires_at, wake_cursor, ack_cursor, created_at, updated_at)`。
- **核心端点**（`src/server/http/app.ts`，挂载于 `/api` Cookie 路由之前）：
  - `GET /api/agent/profile`（Bearer）：返回当前令牌绑定的岗位 Agent 信息、默认 `sessionName` 与授权项目摘要。
  - `POST /api/agent/connect`（Bearer + `verifyOrigin`）：注册/轮换 24h 有效期的 `alk_` 监听密钥，轮换旧密钥时立即 `wakeToken` 断开旧连接；返回 `listenKey`、`authorizedProjectCount` 与离线待回复任务。
  - `POST /api/agent/pending`（Bearer + `verifyOrigin`）：基于双游标（`ack_cursor` / `thread_reads`）返回所有可写授权房间（`forWrite: true`、非暂停、非禁言、未 B4 移出）的新待回复任务，并按需精确加入目标 `thread.room_id`（不轮换既有单项目 `participants.listen_key`）。
  - `GET /listen-agent/:key`（无 Cookie，B5 脱敏）：仅返回 `idle`、`WAKE` 或 `STOP：...`，受 G9/G10 约束；0 授权项目保持挂起返回 `idle`。
- **安全与撤权联动**：撤销令牌、停用 Agent/部门/员工、切换总大脑、重置密码、结束任职均立即清理 `agent_listeners` 并唤醒挂起连接；旧 `alk_` 永不复活。

## 3. `bipolar-connector` 桌面端契约
- **双模式兼容**：绑定配置支持 `scopeMode: 'all' | 'single'`；新绑定默认 `'all'`，存量带 `projectSlug` 的旧配置自动兼容保持 `'single'`；连接未升级旧版 OA（404 或 Cookie 401）或旧兼容令牌（`legacy_token_unsupported`）时自动降级并引导单项目模式。
- **防串群与防互踢**：跨项目队列元素与待审草稿均绑定 `{ projectSlug, projectName, participantId, threadId }`，放行与带意见重跑严格发回原项目原话题；同机禁止两条活跃全项目绑定共用同一令牌，多端争抢 90s 内连续 3 次轮换自动熔断停机。
- **凭据脱敏**：`redactSecrets` 与 `scrubErrorWithToken` 全面脱敏 `Bearer`、`oa_`、`alk_`、`lk_`、`tok_`、`X-Connector-Secret`。
