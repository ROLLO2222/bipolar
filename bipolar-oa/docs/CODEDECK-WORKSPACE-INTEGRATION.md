# Bipolar OA 对接 CodeDeck 云端工作台使用与部署指南

本文档说明如何将企业 **Bipolar OA** 与 **CodeDeck** 平台（或自建 CodeDeck VPS 实例）联动，在不拆分客户主账号、保留既有 VPS 环境与已登录 AI 账号（Claude / Codex / Antigravity）的前提下，为企业不同部门员工提供严格目录隔离的 **「AI 工作台」** 与 **部门共享资料目录**。

> **架构与开源协议隔离**：Bipolar OA 与 CodeDeck 为两个完全独立的仓库与进程，双方仅通过标准化 HTTP / WebSocket 协议通信，无任何跨仓库代码直接引用。

---

## 1. 核心能力概览

1. **CodeDeck 平台按客户单独授权（默认关闭，普通用户 0 影响）**：
   - 仅当 CodeDeck 平台管理员在管理端「客户」页面为指定客户显式开启 **「企业 OA 集成」** 后，该客户账号才允许绑定企业 OA。
   - 未开启的普通 CodeDeck 客户沿用既有门户、桌面端、租赁、钱包与实例免登录流程，体验与功能 100% 不受影响。
   - 平台管理员随时可收回权限：立即撤销该客户的全部 `audience='oa'` 令牌、未使用的 OA 授权码与在途作用域免登票据，并在 60 秒心跳内断开该客户 VPS 上全部在途 OA 员工会话，**且不影响客户本人正常登录门户、桌面端及个人使用实例**。
2. **双模式接入**：
   - **模式 A（CodeDeck 平台账号 OAuth + PKCE + 4 位防钓鱼配对码）**：适用于使用 CodeDeck 官方/自运营平台的企业客户；老板在 OA 一键跳转门户确认授权，OA 服务端以 AES-256-GCM 密文保管长期 OA 凭证并同步名下 VPS 实例。
   - **模式 B（自建 VPS 直连桥接）**：适用于未接入 CodeDeck 管理端的独立 VPS；OA 与 VPS 之间通过共享密钥 `CODEDECK_OA_BRIDGE_SECRET` + HMAC-SHA256 + ±60s 时间窗 + 单次 Nonce 防重放通信。
3. **严格员工级隔离与历史目录零损失接入**：
   - 支持直接发现并绑定 VPS 上已存在的员工目录（如 `/root/张明的工作区`、`/root/李华工作区`），原有文件与历史会话完整保留；也支持在 OA 一键安全新建目录。
   - 员工在自己的个人工作区目录内享有完整 AI Agent、文件编辑、Git、终端能力，但无法看到、读取或修改其他同事的目录、会话、草稿或宿主机凭据。
   - 部门共享目录默认 **只读（`ro`）**（可按需设为 `rw`），根据员工实时在职部门自动挂载；员工在共享目录内发起的对话按 `owner_member_key` 严格私有，同事之间互不可见。
4. **组织生命周期实时回收与离线补偿**：
   - 在 OA 中执行停用员工、结束任职（调岗）、停用部门、重置/修改密码、变更角色、撤销工作区、调整/撤销部门共享目录，或经 AI 变更单（ChangeSet）执行上述操作时，OA 立即通知 CodeDeck VPS 断开该员工的实时 WebSocket（`close 4001`）、终止 PTY、中止后台 AI 任务、取消待派发定时消息并清空排队草稿。
   - 若目标 VPS 暂时离线，撤销指令自动进入 `codedeck_pending_revocations` 队列按指数退避持续重试直至成功。

---

## 2. 部署与开通步骤

### 2.1 CodeDeck 平台管理端授权（模式 A 必做）

1. 将 CodeDeck 平台管理端升级到包含迁移 `015_oa_integration.sql` 与 `016_user_oa_integration.sql` 的版本，启动时自动执行迁移（存量与新注册客户默认 `allow_oa_integration = 0`）。
2. 平台管理员登录 CodeDeck 管理端，进入 **「客户」** 页面：
   - 找到需要接入企业 OA 的客户行，点击行尾 **「更多操作」→「授权企业 OA 集成」**，二次确认后该客户状态列显示 **「允许企业 OA」** 徽标。
   - 需收回时点击 **「收回企业 OA 集成」** 即可即时失效该客户的全部 OA 凭证。

### 2.2 CodeDeck VPS 实例端配置

1. 将目标 VPS 上的 CodeDeck 实例升级至支持 `workspaceScopeV1` 协议的最新版本（旧版实例会被平台与 OA 强制 `409 INSTANCE_UPGRADE_REQUIRED` 拦下，严防降级成 Owner 全权会话）。
2. **强烈建议在 Linux VPS 安装 `bubblewrap`（`bwrap`）启用内核命名空间沙箱**：
   ```bash
   # Debian / Ubuntu
   sudo apt-get update && sudo apt-get install -y bubblewrap

   # CentOS / Rocky / AlmaLinux
   sudo dnf install -y bubblewrap
   ```
   - 启用 `bwrap` 后，员工终端 PTY、Claude Bash、Antigravity 与 Git 子进程均在独立 PID/挂载命名空间内运行：仅挂载该员工授权目录（共享只读目录为内核级 `--ro-bind`），遮蔽 `/etc/codedeck`、`~/.codedeck`、`.env`、`auth.db`、`instance.json` 及敏感环境变量。
   - 无 `bwrap` 时（如开发机 macOS），若员工配置了只读共享目录，系统默认 fail-closed 禁止自由 Shell/Bash 与写模式 Antigravity，防止旁路写穿只读目录。
3. **如使用模式 B（独立自建 VPS 直连，未配置 `DECK_ADMIN_URL`）**：
   - 在 VPS 环境变量中设置高强度共享密钥（≥ 16 字符）：
     ```bash
     CODEDECK_OA_BRIDGE_SECRET="<至少32位随机密钥>"
     ```
   - 重启 CodeDeck 服务。

### 2.3 Bipolar OA 服务端配置

Bipolar OA 启动时会自动迁移至 SQLite Schema v3（新增 6 张 `codedeck_*` 表）。重点环境变量：

| 环境变量 | 说明 | 建议值 |
|----------|------|--------|
| `PUBLIC_URL` | OA 对外访问基址（用于生成 OAuth 回调地址与 `postMessage` Origin 白名单） | 如 `https://oa.company.com` |
| `OA_SECRET_ENCRYPTION_KEY` | 加密存放 CodeDeck 凭证的 32 字节主密钥（HEX/Base64，未设时自动生成 `<DATA_DIR>/.codedeck-seal.key`，`0600` 权限） | 生产建议显式注入或**异地备份 `.codedeck-seal.key`** |
| `CODEDECK_ALLOW_PRIVATE_HOSTS` | 生产默认 `false`（严格 SSRF 拦截回环/私网/元数据 IP）；内网自建场景按需开启 | 生产公网保持关闭，内网优先用白名单 |
| `CODEDECK_ALLOWED_HOSTS` | 逗号分隔的允许直连内网主机名或 IP 白名单（如 `10.0.1.20,vps.internal`） | 按需配置 |

> **安全运维提示**：`<DATA_DIR>/.codedeck-seal.key` 一旦丢失，数据库内已加密的 CodeDeck 连接凭证将无法解密，需要重新绑定；做灾备时请将该密钥与 SQLite 数据库分开妥善备份。

---

## 3. OA 管理员与员工使用指引

### 3.1 老板绑定 CodeDeck 与同步实例

1. 使用老板账号登录 Bipolar OA，点击左侧导航 **「云端工作区」**。
2. **接入方式二选一**：
   - **绑定 CodeDeck 平台账号（模式 A）**：填写连接名与 CodeDeck 门户地址（如 `https://www.codedeck.top`）→ 点击发起绑定 → 记下弹窗中的 **4 位防钓鱼配对码** → 在新开的 CodeDeck 门户确认页核对回调域名、输入 4 位配对码并点击「确认授权」→ 自动跳回 OA（内网无公网回调时亦可复制一次性授权码粘贴回 OA）并同步 VPS 实例与能力位（`workspaceScopeV1`、`bwrap` 状态）。
   - **添加直连 VPS（模式 B）**：填写连接名、VPS 地址、与 VPS 一致的 `CODEDECK_OA_BRIDGE_SECRET` 及沙箱策略（默认 `auto`，生产 Linux 可选 `strict`）。

### 3.2 分配员工个人目录与部门共享目录

- **个人工作区（老板 / 系统管理员）**：
  - 选择目标员工与在线 VPS 实例，从「发现远端目录」中直接选中 VPS 已有历史目录（如 `张明的工作区`）或安全新建子目录；
  - 按需配置允许的模型供应商（`Claude` / `Codex` / `Antigravity`）、是否开放终端及是否允许新建/克隆子项目。
  - 系统自动校验目录唯一性与父子嵌套冲突，禁止绑定 `/`、总根目录、`workspaces`/`shared` 容器父目录或隐藏目录（`.codedeck`/`.ssh`/`.claude` 等）。
- **部门共享目录（老板 / 系统管理员 / 对应活跃部门负责人）**：
  - 选择部门与 VPS 实例，绑定已存在的共享目录或在 `shared/` 下安全新建目录，默认 **只读（`ro`）**，按需切换 **读写（`rw`）**。
  - 任何调整或撤销均自动通知 VPS 即时刷新受影响部门成员的工作台会话。

### 3.3 员工使用「AI 工作台」

1. 员工使用自己的 OA 账号登录 Bipolar OA，点击左侧导航 **「AI 工作台」**。
2. 页面自动申请一次性受限免登票据并内嵌加载专属工作台：
   - 仅显示本人的个人工作区与所属在职部门的共享目录；
   - 若管理员刚新增实例，首次切入时页面会自动执行一次受守卫刷新以同步最新 CSP `frame-src` 白名单；
   - 在共享目录中若需克隆外部私有 GitHub 仓库（需已获授新建项目权限），可直接在向导中填写个人 GitHub 访问令牌（仅通过环境变量传给 `https://github.com`，绝不借用公司主账号已保存的令牌）。

---

## 4. 常见问题排查

1. **门户授权页提示「暂未开通企业 OA 集成权限」或 OA 连接自动变为「已断开」**：
   - 请联系 CodeDeck 平台管理员在管理端「客户」页为该企业客户账号开启 **「授权企业 OA 集成」**，开启后由老板在 OA 后台重新绑定。
2. **OA 提示「目标实例未升级支持 workspaceScopeV1 隔离协议」**：
   - 请先升级该 VPS 上的 CodeDeck 实例至最新版本，再在 OA「云端工作区」点击 **「同步实例」**。
3. **员工无法在个人工作区打开终端或报 `WORKSPACE_BWRAP_REQUIRED`**：
   - 请检查实例是否开启了 `strict` 沙箱策略，或为员工配置了只读共享目录但 VPS 尚未安装 `bubblewrap`。在 Linux VPS 安装 `bubblewrap` 后点击「同步实例」即可恢复完整隔离终端能力。
