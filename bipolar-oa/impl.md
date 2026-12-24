# `bipolar-oa` 第一版（方案 A）实施与验证记录（impl.md）

> 对应计划：[PLAN.md](PLAN.md)（v1.2） · 视觉规范：[docs/UI-UX-SPEC.md](docs/UI-UX-SPEC.md)（v3.0）  
> 仓库目录：`/Volumes/project/BipolarSystem/bipolar-oa`  
> 技术栈：全栈 TypeScript（Node.js 22+ / Express 5 / SQLite `better-sqlite3` WAL / `@modelcontextprotocol/sdk` 无状态 Streamable HTTP / React 19 / Tailwind CSS v4 / Vite / Vitest）

---

## 一、方案 A 第一版交付范围核对

- **已交付 9 个模块**：
  - `M01` 账号与组织（部门、员工、多任职兼岗、部门负责人、业务范围标签、最后活跃老板保护、内置 `admin` 仅首启初始化与安全停用）
  - `M02` 四维权限与即时回收（部门默认隔离、显式授权、敏感项目“主人 + Agent”双授权、`sysadmin` 管理/内容分权、`access_denies` 显式拒绝优先、分支停用双阻断）
  - `M03` Agent 身份与令牌解耦（岗位 Agent / 唯一总大脑、基础职责 `dutySummary ≤ 200` 字、技术名/显示名分离、多令牌共享同一参与者身份、分级撤权与旧兼容令牌隔离）
  - `M04` 协作空间与实时流转看板（部门/跨部门/全公司/敏感项目、聊天室、话题、员工实名发言快照、实时流转看板由真实成员/在线态/收件关系驱动）
  - `M05` 安全限制（Guard `G1–G10` 全局默认值、聊天室覆盖、全局急停、拦截流水行级过滤）
  - `M06` AI 代办与确认中心（按生效差异动态分档、总大脑强制老板确认、纯人工操作禁用代办、显式 `itemId` 与类型化前序 `$ref` DAG、审批人拆单、`BEGIN IMMEDIATE` 原子单次消费、初始密码一次性返回）
  - `M09` 总大脑基础能力（唯一老板总大脑标记、组织与基础职责查询、敏感项目隔离、切换总大脑撤旧令牌与作废待批单）
  - `M14` 操作记录（只追加 `audit_log` + SQLite `BEFORE UPDATE/DELETE` 防篡改触发器 + 递归凭证剥离 + 分页前按角色 SQL 行级裁剪）
  - `M15` 系统设置与运维（健康自检、品牌名配置、在线热备份、`scripts/backup.sh` 30 天保留、`Dockerfile` / `docker-compose.yml`）
- **已交付 18 个标准网页页面 + 实时流转看板**：
  - `P01` 登录与首次改密（`web/src/pages/LoginPage.tsx`）
  - `P02` 个人设置与有效权限来源（`web/src/pages/ProfilePage.tsx`）
  - `P03` 工作台（`web/src/pages/WorkbenchPage.tsx`）
  - `P04 / P05 / P06 / P07` 协作聊天室、话题详情、发起话题、新建项目与聊天室（`web/src/pages/RoomsPage.tsx`）
  - 实时流转看板（`web/src/pages/FlowBoard.tsx`，内嵌于聊天室切换且独立侧栏入口直达）
  - `P24 / P25` 确认中心与确认页（`web/src/pages/ConfirmationsPage.tsx`，支持 `#/confirm/:token` 定位）
  - `P26` 我的 Agent（`web/src/pages/MyAgentsPage.tsx`）
  - `P27` 部门管理与分支总闸（`web/src/pages/DepartmentsPage.tsx`）
  - `P28` 账号管理（`web/src/pages/UsersPage.tsx`）
  - `P29` 岗位与权限（`web/src/pages/PermissionsPage.tsx`）
  - `P30` 项目管理与重新准入（`web/src/pages/ProjectsPage.tsx`）
  - `P31` Agent 总览与总大脑切换（`web/src/pages/AgentsOverviewPage.tsx`）
  - `P35` 安全限制设置（`web/src/pages/GuardPage.tsx`）
  - `P36` 操作记录（`web/src/pages/AuditPage.tsx`）
  - `P37` 系统设置（`web/src/pages/SettingsPage.tsx`）
- **已交付 12 个 MCP 工具**：
  - 9 个向后兼容基础协作工具：`list_rooms`、`join`、`room_status`、`start_thread`、`reply`、`resolve_thread`、`check_inbox`、`wait_for_messages`、`read_thread`
  - 3 个按需可见 AI 代办工具：`query_org_and_permissions`、`submit_change_set`、`get_change_set_status`
- **严格守住边界（未提前交付二/三版与增项）**：未构建任务/子任务引擎（`M08`）、NAS 文件权限网关、跨平台桌面连接器（`M16`/`C01`）、规范/资料/插件/流程引擎（`M07`/`M10–M13`）及自动技能派单。

---

## 二、核心代码结构与关键安全不变量实现清单

### 2.1 服务端核心层（`src/server/`）

| 文件 | 职责与落地的关键安全/架构不变量 |
|---|---|
| `src/server/config.ts` | 仅读 `HUB_HOST`（忽略全局 `HOST`）；生产环境（`NODE_ENV=production`）强制要求 `https://` `PUBLIC_URL`；可配置默认品牌名与副标题 |
| `src/server/crypto.ts` | Node 原生 `scrypt` 哈希（带 8 并发信号量防 DoS）；`timingSafeEqual`；32 字节安全随机令牌与 14 位强初始密码生成；不可复用技术名 `tok_a<id>_<hex>` |
| `src/server/db.ts` | 版本化事务迁移（`CURRENT_SCHEMA_VERSION = 2`）；保留 12 张基础表 + 新增 9 张 OA 表；唯一部分索引 `idx_participants_agent_proj_sess`、`idx_agents_active_brain`、`idx_agents_active_membership`、`idx_access_grants_active`、`idx_access_denies_active`、`idx_change_sets_idem`；触发器 `trg_audit_log_no_update`、`trg_audit_log_no_delete`、`trg_agents_validate_insert/update`；旧库迁移清空 `sessions`、标记 `is_legacy=1`、保留 G1 迁移、`PRAGMA foreign_key_check` |
| `src/server/core/context.ts` | 强类型 `UserActor / AgentActor / LegacyTokenActor / SystemActor` 与数据库行定义 |
| `src/server/core/errors.ts` | 统一 `HubError` 与 `G1–G10` 规则说明，严禁枚举无权项目或全局机器名 |
| `src/server/core/limits.ts` | `G1–G10` 参数校验范围与 `isLimitRelaxed`（供变更单放宽升档判定） |
| `src/server/core/notifier.ts` | 支持 `wakeToken`、`wakeAgent`、`wakeRoom`、带权限元数据 `InternalEvent` 与 `disconnectUser` SSE 立即断连钩子 |
| `src/server/core/audit.ts` | 只追加写入（禁 `INSERT OR REPLACE`）；递归剥离一切口令/哈希/令牌字段；按 `boss/sysadmin/部门负责人/跨部管理者/普通员工` 在 SQL 分页前行级过滤且隐藏无权敏感项目 |
| `src/server/core/policy.ts` | 四维权限核心：`sysadmin` 读对话必有老板签发 `user` 授权（B3）；兼岗按绑定 `membership_id/department_id` 严格求交（B3）；敏感项目“主人 + Agent”双授权（B3）；`access_denies` 优先拒绝（B4）；停用分支阻断本分支 Agent 全入口及其他 Agent 在该部门项目写入（B4）；旧兼容令牌仅限内置 admin 活跃期访问旧项目（B2）；`filterSseEventForUser` 逐事件与 `presence.roomIds` 逐项裁剪（B5） |
| `src/server/core/org.ts` | 部门与分支总闸（停用即时唤醒，恢复仅老板）、员工生命周期与分级密码重置、保护最后一名活跃已改密 `boss`（H2）、停用内置 `admin` 同事务永久撤销所有旧兼容令牌（B2）、结束任职同事务停用绑定 Agent 与撤销令牌（B4）、在线 `db.backup()` 热备份 |
| `src/server/http/auth.ts` | 多账号 `sessions`、同形登录报错、四层防爆破（单账号 5 次锁 15 分钟 + IP 限频 + 全局容量 + `scrypt` 信号量）、`must_change_password=1` 精确白名单 |
| `src/server/core/agents.ts` | Agent 身份与令牌解耦（B1）、仅本人可开代办与签发令牌、老板切换总大脑同事务撤原令牌并作废待批单（B6）、分级撤销（管理员禁撤老板令牌 H5） |
| `src/server/core/chat.ts` | 项目/授权/拒绝名单/聊天室/话题/消息/Guard `G1–G10`；`join` 按 `agent_id` 复用 `participant` 且绝不清除 `removed_at` 或绕过 `access_denies`（B1/B4）；`wait_for_messages` 与 `/listen/:key` 每次 `await` 后全量重验权限；`/listen` 仅返回最小脱敏信号不泄露标题与条数（B5）；员工发言保存当时姓名与部门岗位快照（M2）；`getFlowBoard` 实时流转看板聚合 |
| `src/server/core/changeset.ts` | 30 个受控操作白名单；按实际生效差异动态分档；总大脑与老板名下全部管理变更强制老板确认（B6）；显式 `itemId` + 类型化前序 `$ref` DAG 校验；审批人拆单（H1）；冻结版本号防 TOCTOU 与服务端独立中文摘要；`BEGIN IMMEDIATE` 原子条件单次消费、二次全重验、防前项自提权、一次性 `createdUserSecrets` 闭环（B7/H3） |
| `src/server/core/format.ts` | 9 个基础协作 MCP 工具兼容文本格式 + 脱敏 `/listen` 输出 + 3 个代办工具格式 |
| `src/server/mcp/tools.ts` | 无状态 Streamable HTTP MCP 服务端，3 个代办工具注册与调用双校验 |
| `src/server/http/api.ts` & `app.ts` | 全量 REST API（统一 `Cache-Control: no-store`）、严格 CSP、精确 Origin 防 CSRF、`/api/stream` 心跳级会话重验与权限裁剪 SSE、`/mcp`、`/listen/:key`、`/healthz` |

### 2.2 前端统一液态玻璃 UI（`web/src/`）

- 严格落地 [docs/UI-UX-SPEC.md](docs/UI-UX-SPEC.md) v3.0：
  - 默认 **浅色 Apple Liquid Glass** + 顶栏一键切换 **暗夜指挥台**；
  - `backdrop-filter` 严格限定于顶层 5 处静态浮层，滚动列表零模糊；
  - 侧栏展开固定 `232px`（折 `68px`），品牌文字 `flex:1; min-width:0; text-overflow:ellipsis` 杜绝与折叠按钮重叠；
  - 状态标签、按钮、分段选项与图例一律 `white-space: nowrap; flex-shrink: 0`；
  - 全部 18 页面与实时流转看板 100% 复用 `web/src/components/ui/`（`AppShell`、`Button` 6 变体、`SegmentedControl`、`Modal` / `ConfirmModal`、`Drawer`、`Chip`、`SecretCard`、`Toast`、`MessageBody` 零 `innerHTML` 纯文本渲染）；
  - `< 1280px` 下实时流转看板右栏自动收起为点击节点浮出玻璃抽屉；`< 768px` 手机端自动切换为底部 4 项悬浮玻璃 Dock 与 `16px` 防缩放输入框。

### 2.3 脚本、容器与文档

- 演示种子脚本：[scripts/seed-demo.ts](scripts/seed-demo.ts)（`npm run seed:demo`）
- 端到端冒烟脚本：[scripts/smoke.ts](scripts/smoke.ts)（`npm run smoke`）
- 每日在线热备份脚本：[scripts/backup.sh](scripts/backup.sh)（SQLite `.backup` + `PRAGMA integrity_check` + 30 天自动清理）
- 容器部署：[Dockerfile](Dockerfile)、[docker-compose.yml](docker-compose.yml)
- 运维与验收文档：[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)

---

## 三、已执行的自动化与真实浏览器验证记录

| 验证项 | 命令 / 方式 | 结果 |
|---|---|---|
| 前后端 TypeScript 类型检查 | `npm run typecheck` | ✅ 0 错误 |
| 生产前端（Vite）+ 服务端（tsc）构建 | `npm run build` | ✅ `dist/web`（127.59 kB gzip JS / 8.45 kB gzip CSS）+ `dist/server` 构建通过 |
| 单元测试、安全负向测试、下载安全测试、Codex 回归与羽绒服 E2E | `npm test` | ✅ 9 个测试文件、27 项用例全部通过（1.90s） |
| 实机冒烟验证（含登录改密、逐条断言与流转边方向校验） | `npm run smoke` | ✅ HTTP + MCP + 财务越权拦截 + 流转看板真实方向/正文 + 在线热备份全部通过 |
| 全 18 页面 + 实时流转看板 + 多角色 + 390px 真实浏览器交互测试 | Orca 无头浏览器 E2E 脚本 | ✅ 19/19 项全部通过（登录错密拦截、原子审批弹一次性密码、看板实时与第 1 步零剧透渐进回放、实名发言、令牌签发、建部门/建员工、热备份、`boss/sysadmin/employee` 角色隔离、390px 抽屉菜单与 Dock、全程 0 Console Errors） |
| 演示种子 + 热备份 + 恢复演练实测 | `seed:demo` + `scripts/backup.sh` + 恢复校验 | ✅ `settings.last_backup` 自动登记（手动为 `manual` / 脚本为 `scheduled`），恢复后 `PRAGMA integrity_check = ok`、`PRAGMA foreign_key_check` 0 错误 |

---

## 四、两轮 Codex Review（`gpt-6.3-astra`, `high`）闭环与修复记录

- **第一轮审查**：结论「修改后通过」，指出 2 项阻塞、6 项高风险、9 项中风险与 2 项建议（确认未越界建设 V2/V3/增项，前端未调用 `dangerouslySetInnerHTML`）。
- **第二轮复审（针对提交 `1c807b5`）**：确认 **0 阻塞**，11 项已闭环，并指出 8 项残余边界场景（`#4` 迟到 POST 回写、`#6` 多总大脑会话坐标、`#10` 回放第 1 步提前复用终态、`#11` 房间覆盖漏 2 项及合并残留、`#12` 摘要缺旧→新值、`#15` Guard 请求期间新输入被覆盖、`#16` 目录 mtime 误标来源、`#18` 弹层 `onClose` 依赖导致输入抢焦点）。以下 19 项及二轮 8 项残余边界均已完成修复并在仓库测试与真实浏览器 E2E 中复验通过：

| 级别 | Codex 发现项 | 修复落地位置与复验结果 |
|---|---|---|
| **Blocking #1** | 同项目混合单（直执 + 确认）自增版本引发误冲突且名称先落库 | `src/server/core/changeset.ts`：识别与 confirm 项共享 `(table, id)` 的 direct 项并整体延至审批事务原子执行，保留外部 TOCTOU 检查；单测闭环 ✅ |
| **Blocking #2** | 确认中心拒绝弹窗未固定目标单，SSE 刷新时可能误拒另一单 | `web/src/pages/ConfirmationsPage.tsx`：打开时固定 `rejectTarget = { id, code, title }`；刷新发现状态变化立即关闭弹窗并提示；提交严格用锁定 ID ✅ |
| **High #3** | 变更单执行 `pause_room` / `set_global_pause` 未在提交后唤醒等待者 | `src/server/core/changeset.ts`：直执与批准统一使用 `PostCommitBag` 收集唤醒与断连列表，事务提交后去重派发；单测闭环 ✅ |
| **High #4** | 聊天室切换回跳、快切错发与迟到 POST 覆写新房间 | `web/src/App.tsx` + `web/src/pages/RoomsPage.tsx`：初始定位消费一次即清空；引入 `roomReqSeq / threadReqSeq` 与 `selectedRoomIdRef / selectedThreadIdRef` 双向核对，切换即递增序号并清空旧详情，所有异步回写与发送均校验当前房间/话题一致性，草稿按话题隔离 ✅ |
| **High #5** | 看板 81+ 条长话题停更、最新 10 条已解决漏掉更早开放话题 | `src/server/core/chat.ts`：直接查询最新未解决话题，消息改 `ORDER BY id DESC LIMIT 80` 后反转；单测闭环 ✅ |
| **High #6** | 同 Agent 多会话节点重叠 / 多总大脑会话漏坐标 | `src/server/core/chat.ts` + `web/src/pages/FlowBoard.tsx`：参与者统一用唯一 `part-<pid>` ID；拓扑布局收集全部 `isBrain` 节点分配独立坐标，不漏点不漏边 ✅ |
| **High #7** | 手机端（390px）缺少完整导航、个人设置与退出入口 | `web/src/components/ui/AppShell.tsx`：移动端顶栏 `☰` 展开同源角色过滤玻璃抽屉（含个人设置与退出登录），底部 Dock 保持 4 项；390px 浏览器实测通过 ✅ |
| **High #8** | 并发双批准、恢复演练与用户手册证据补充 | 新增 `test/codex-fixes.test.ts`（含 HTTP 并发双批准 `[200, 409]`）、实测 `backup.sh` + 恢复校验、新增 `docs/USER-GUIDE.md`、完成全 18 页面真实浏览器交互验收 ✅ |
| **Medium #9** | 变更单列表先 `LIMIT 100` 再过滤且发起人与审批人口径混淆 | `src/server/core/changeset.ts` + `ConfirmationsPage.tsx`：SQL 层先区分 `pending / submitted / history` 再限量，「待我确认」与角标同口径 ✅ |
| **Medium #10** | 看板实名归因失真与回放第 1 步复用终态内容 | `src/server/core/chat.ts` + `web/src/pages/FlowBoard.tsx`：实名员工独立 `user-<uid>` 节点；回放按当前步切片独立推导节点状态/消息与检查器内容；浏览器实测第 1 步零剧透、4/4 完整呈现 ✅ |
| **Medium #11** | 房间全 9 项 Guard 覆盖编辑与恢复继承残留、项目属性编辑缺失 | `web/src/pages/RoomsPage.tsx`（补齐含 `participantMsgWindowMin / participantThreadsPerHour` 在内的全部 9 项覆盖与清空）+ `src/server/core/chat.ts`（支持 `reset: true` 干净重置）+ `ProjectsPage.tsx` 属性编辑；单测闭环 ✅ |
| **Medium #12** | 变更摘要缺少旧→新值，高风险批准缺二次确认弹窗 | `src/server/core/changeset.ts`（补齐 `update_department / update_room / update_project / set_membership_scopes / update_membership_head / end_membership` 旧→新值摘要）+ `ConfirmationsPage.tsx` 高风险具名二次确认；单测闭环 ✅ |
| **Medium #13** | 员工 `PATCH /api/users/:id` 非原子、空补丁与不存在 ID 缺陷 | `src/server/core/org.ts` `updateUserAtomic` 前置校验 + 单事务落库（空补丁 400、不存在 404、非法角色绝不部分落库）；单测闭环 ✅ |
| **Medium #14** | 审计页缺少翻页与动作/日期筛选 | `web/src/pages/AuditPage.tsx` + `web/src/api.ts`：接入 `action / fromTs / toTs / offset / limit=50` 及翻页 ✅ |
| **Medium #15** | 管理页缺筛选、Guard 缺字段及 SSE 覆盖编辑中草稿 | 补齐 `UsersPage / AgentsOverviewPage` 多维筛选与 `GuardPage` 全部 15 项字段 + 拦截流水定位 + `dirtyRef` 实时保护，杜绝请求期间新输入被覆盖 ✅ |
| **Medium #16** | 定时 `backup.sh` 与 `P37` 状态脱节或手动备份被 mtime 误标 | `scripts/backup.sh` 与 `org.runOnlineBackup` 均在 `PRAGMA integrity_check = ok` 后写入 `settings.last_backup`（明确 `scheduled / manual`）；`getSystemHealth` 仅采信已校验登记记录，单测闭环 ✅ |
| **Medium #17** | 今日统计采用滑动 24 小时而非自然日零点 | `src/server/core/chat.ts` 改为本地自然日零点统计；跨日单测闭环 ✅ |
| **Suggestion #18/#19** | 弹层焦点管理与输入抢焦点、主题变量与冒烟断言加固 | `Modal.tsx` / `Drawer.tsx` 使用 `onCloseRef` 并将焦点 `useEffect` 仅绑定 `[open]`，优先聚焦表单输入并补齐 `Tab / Shift+Tab` 焦点圈定；`FlowBoard` SVG 全用主题变量；`scripts/smoke.ts` 补齐登录/改密/消息/边方向全量断言 ✅ |
| **Codex R3 闭环** | 第三轮审查（`84bcdc6`）发现的 1 高风险 + 3 中风险 + 4 建议 | `FlowBoard.tsx` 回放模式严禁回退 `board.nodes` 并加请求序号防串读；`RoomsPage.tsx` 发送成功按提交快照清草稿并发送中禁用输入；`GuardPage.tsx` 用 `draftVersionRef` 防止保存期新输入被覆盖；`changeset.ts` 补齐姓名旧→新、撤销授权/禁言/撤销令牌完整对象与状态摘要（新增 `test/downloads.test.ts` 覆盖）；补齐 `Modal/Drawer` Tab 焦点圈定与文档品牌统一 ✅ |
| **客户端下载中心** | 新增三端安装包下载页与受控下载 API | `src/server/core/downloads.ts` + `GET /api/downloads` / `:filename`（登录态 + 首次改密拦截 + manifest 白名单 + 双端 `realpath` 防软链逃逸 + `res.download` 原生 `Range/206` + 纯只读不写 `audit_log`）；`DownloadsPage.tsx` 智能识别 Apple Silicon M 芯片并列三端下载；`MyAgentsPage.tsx` 一键复制桌面连接器配置 JSON；`Dockerfile`/`docker-compose.yml` 补 `/downloads:ro` 挂载与 `scripts/sync-downloads.sh` ✅ |

> **说明（仓库/本地环境已验 vs. 客户现场试点项）**：以上自动化测试、冒烟测试、备份恢复演练与 18 页面真实浏览器交互验收均已在本机真实执行通过；**尚待客户现场试点阶段完成**的外部环境项为：在客户真实 Windows / macOS 员工电脑上接入三款客户端（Claude Code / Codex / Antigravity）完成兼容性签字记录，以及在客户内网部署环境完成现场试运行与培训验收。

