# Bipolar OA · 群晖 Synology DS1019+ 内网 NAS 权限网关部署与接入指南

> 适用环境：客户公司内网独立宿主机部署 Bipolar OA + 群晖 **Synology DS1019+（DSM 6.2.3，内网 IP `192.168.110.49`）**。

---

## 一、整体拓扑与安全收权原则

```
员工浏览器 / 员工 Agent（Claude Code / Codex / Antigravity）
                        │
                        ▼
           Bipolar OA（内网电脑 / 服务器）
        四维权限判定（部门 / 员工 / 岗位 Agent / 敏感双授权）
        路径防穿越 / 软链阻断 / 哨兵防脱挂 / 全量审计
                        │
              SMB3 / NFS 受控挂载卷
                        ▼
        群晖 Synology DS1019+（192.168.110.49）
      共享文件夹（如 /company_nas，仅服务账号可访问）
```

> **重要安全前提**：为了保证全公司资料权限统一由 Bipolar OA 管控，请在群晖 DSM 中为 Bipolar OA 创建专用服务账号（例如 `bipolar_oa_svc`），并逐步回收普通员工对受控共享目录的直接 SMB/File Station 访问权限，统一改由 Bipolar OA 网页端「NAS 资料库」与 Agent MCP 工具受控访问。

---

## 二、群晖 DSM 6.2.3 侧准备步骤（`192.168.110.49`）

1. **创建受控共享文件夹**（或选用现有共享文件夹，如 `company_nas`）：
   - 打开 DSM **控制面板 → 共享文件夹 → 新增**（名称例如 `company_nas`）。
   - 无需提前手动建完所有部门子目录——接入 Bipolar OA 后，老板或管理员可直接在 OA 网页端「NAS 权限管理」里动态绑定既有目录，或一键新建部门目录（如 `design`、`dev`、`product`、`ops`、`shared`）。
2. **创建 OA 专用服务账号**：
   - 打开 **控制面板 → 用户账号 → 新增**，新建 `bipolar_oa_svc`，设置强密码。
   - 仅授予其对 `company_nas` 共享文件夹的「可读写」权限。
   - 对不需要员工直连绕过 OA 的受控目录，在共享文件夹权限中移除普通员工的直连访问权限。
3. **检查 SMB 3.0 与安全选项**：
   - 打开 **控制面板 → 文件服务 → SMB → 高级设置**：
     - 最大 SMB 协议设为 `SMB3`，最小 SMB 协议建议 `SMB2`（禁用 SMB1）；
     - 取消勾选任何允许跨共享软链接（`wide links`）的非默认选项。

---

## 三、OA 宿主机挂载群晖 NAS

### 方案 A：Linux 宿主机（推荐，SMB 3.0）

1. 安装 CIFS 工具并创建挂载点：
   ```bash
   sudo apt-get update && sudo apt-get install -y cifs-utils
   sudo mkdir -p /mnt/synology
   ```
2. 创建仅 root 可读的凭据文件 `/etc/bipolar-nas.creds`：
   ```bash
   sudo tee /etc/bipolar-nas.creds >/dev/null <<'EOF'
   username=bipolar_oa_svc
   password=请替换为强密码
   EOF
   sudo chmod 600 /etc/bipolar-nas.creds
   ```
3. 手动挂载测试（务必使用 `vers=3.0,noserverino,nounix,iocharset=utf8,soft,actimeo=1`，避免机械盘休眠或断网造成 OA 挂死）：
   ```bash
   sudo mount -t cifs //192.168.110.49/company_nas /mnt/synology \
     -o credentials=/etc/bipolar-nas.creds,vers=3.0,noserverino,nounix,iocharset=utf8,soft,actimeo=1,uid=$(id -u),gid=$(id -g),file_mode=0644,dir_mode=0755
   ```
4. 写入 `/etc/fstab` 实现开机自动挂载：
   ```fstab
   //192.168.110.49/company_nas /mnt/synology cifs credentials=/etc/bipolar-nas.creds,vers=3.0,noserverino,nounix,iocharset=utf8,soft,actimeo=1,nofail,_netdev 0 0
   ```

### 方案 B：macOS 宿主机（内网 Mac 充当 OA 服务器）

1. 在 Finder 按 `Cmd + K` 连接 `smb://192.168.110.49/company_nas`，使用 `bipolar_oa_svc` 登录并勾选保存钥匙串；挂载路径通常为 `/Volumes/company_nas`。
2. 或使用命令行挂载：
   ```bash
   mkdir -p /Volumes/company_nas
   mount_smbfs "//bipolar_oa_svc@192.168.110.49/company_nas" /Volumes/company_nas
   ```

### 方案 C：Windows 宿主机

将 `\\192.168.110.49\company_nas` 映射为固定盘符（例如 `Z:\`）并配置为服务账户开机自动重连。

---

## 四、在 Bipolar OA 中启用 NAS 权限网关

1. **配置环境变量（`.env`）**：
   ```env
   # 宿主机允许作为 NAS 挂载卷的白名单根目录（Fail-Closed：未配置则默认关闭）
   NAS_ALLOWED_ROOTS=/mnt/synology
   # 网页单文件上传上限（MB，默认 100，最高 51200 即 50GB；大文件自动启用 32MB 分片断点续传）
   NAS_MAX_UPLOAD_MB=20480
   # Agent MCP 单次读/写上限（KB）
   NAS_MAX_AGENT_READ_KB=256
   NAS_MAX_AGENT_WRITE_KB=1024
   ```
   - 若采用 **Docker Compose** 部署，请取消 `docker-compose.yml` 中 `/mnt/synology -> /nas`（含 `propagation: rslave`）的注释，并将 `.env` 设为 `NAS_ALLOWED_ROOTS=/nas`。
   - 若前端通过 **Nginx** 等反向代理提供内网 HTTPS 访问，请确保配置 `client_max_body_size 128m;`（须大于 32 MB 单分片体积）与 `proxy_request_buffering off;`（流式直透大文件分片不落反代缓存）。
2. **重启 Bipolar OA 服务**。
3. **网页端动态配置目录层级与权限（零改代码）**：
   - 使用老板账号登录 Bipolar OA → 左侧「**组织与权限 → NAS 权限管理**」；
   - 在「挂载卷管理」中点击「**登记挂载卷**」，填写路径 `/mnt/synology`、协议 `smb`、群晖地址 `192.168.110.49`、共享名 `company_nas`（系统会自动写入防脱挂哨兵 `.bipolar-nas-mount.json` 并展示实时磁盘容量）；
   - 在「目录空间与权限」中点击「**新建 / 绑定目录空间**」：
     - 可点击「浏览挂载卷现有目录」直接勾选群晖中已有目录；
     - 或直接输入如 `design`、`dev`、`product`、`ops` 并勾选「目录不存在时自动在 NAS 新建」，分别绑定对应部门并设为部门空间；
     - 机密目录（如底价/薪酬/合同）由老板勾选「**敏感空间**」（强制实行老板逐人 + 岗位 Agent 双授权，无权者与系统管理员完全不可见）。

---

## 五、跨部门文件授权与 Agent MCP 联动

启用 `NAS_ALLOWED_ROOTS` 后，已接入 Bipolar OA MCP 的员工 Agent（Claude Code / Codex / Antigravity）会自动获得 4 个受控文件工具：

| MCP 工具 | 功能说明 | 安全边界 |
|---|---|---|
| `nas_list_spaces` | 列出当前 Agent 有权访问的 NAS 目录空间 | 自动过滤无权与敏感空间，兼岗 Agent 严格按绑定部门求交 |
| `nas_list_files` | 列出受权空间内子目录与文件 | 自动跳过软链接及群晖 `@eaDir`/`#recycle` 等元数据 |
| `nas_read_file` | 读取文本资料（设计说明、文案、JSON、代码等） | 默认上限 256 KB，二进制文件只返回元信息 |
| `nas_write_file` | 在拥有读写权限的空间新建或更新文本成果 | 默认上限 1 MB，禁覆写二进制资产，受 G9 全局暂停约束 |

- **跨部门临时申请闭环**：当开发部 Agent 需要读取设计部 NAS 目录时，可通过 `submit_change_set` 提交 `grant_nas_access` 变更单（指定 `space`、只读 `ro`、`durationHours` 与事由），老板在 OA「确认中心」一键批准后即时生效，到期自动失效，或随时在「NAS 权限管理」一键撤权。
- **全部文件读写与授权变更**均写入防篡改只追加审计日志（`audit_log`），敏感空间文件访问记录对无权员工与系统管理员自动屏蔽。

---

## 六、常见问题排查

1. **界面提示「挂载卷离线 / 哨兵丢失」**：说明宿主机与群晖 `192.168.110.49` 的 SMB 连接已断开，网关已主动拒绝写入防止数据误落到宿主机系统盘。请重新执行宿主机 `mount` 命令后刷新页面即可自动恢复在线。
2. **报错「不允许挂载系统/数据目录」**：系统内置双向安全排斥，严禁将 `/`、`DATA_DIR`、`DOWNLOADS_DIR`、代码目录或 `/etc` 加入挂载根，请使用独立挂载目录如 `/mnt/synology`。
3. **看不到某些文件或文件夹**：网关自动隐藏群晖 `@eaDir`、`#recycle`、`#snapshot`、`.DS_Store`、临时上传 `.part` 文件以及所有符号链接。
