# Bipolar OA · 群晖 NAS 接入完整操作手册

> **适用环境**：客户公司内网 **Mac mini**（或 Linux 服务器）部署 Bipolar OA + 群晖 **Synology DS1019+（DSM 6.2.3，内网 IP `192.168.110.49`）**。  
> **适用版本**：Bipolar OA（含 NAS 四维权限网关、Agent MCP 四工具及 20–50 GB 大文件分片断点续传）。

---

## 一、接入原理与整体架构

```text
员工浏览器（NAS 资料库） / 员工 Agent（Claude Code · Codex · Antigravity）
                                │
                          内网 HTTPS / HTTP
                                ▼
               Bipolar OA（公司内网 Mac mini / 服务器）
        ┌──────────────────────────────────────────────┐
        │ • 四维权限引擎（部门 / 员工 / 岗位 Agent / 敏感双授权） │
        │ • 路径防穿越 / 软链阻断 / 大小写防重叠 / 哨兵防脱挂   │
        │ • 大文件 32MB 分片断点续传（最高 50GB） & 流式下载     │
        │ • 全量防篡改审计日志（audit_log）                    │
        └──────────────────────────────────────────────┘
                                │
                      SMB 3.0 挂载卷（内网直连）
               smb://192.168.110.49/Bipolar-lab
                                ▼
              群晖 Synology DS1019+（192.168.110.49）
           共享文件夹（如 Bipolar-lab、BIPOLAR-2 等）
```

### 核心设计原则
1. **默认关闭（Fail-Closed）**：只有宿主机在 `.env` 显式配置 `NAS_ALLOWED_ROOTS` 后，NAS 网关和 Agent 的 `nas_*` MCP 工具才会启用。
2. **目录零写死**：不在代码里写死部门路径，全部在 OA 后台「NAS 权限管理」动态绑定群晖现有目录或一键新建目录。
3. **平滑收权**：群晖侧新建 OA 专用服务账号后，可先让员工试跑 OA，再分批回收员工直连 SMB/File Station 权限，实现无痛过渡。
4. **防脱挂保护**：登记 SMB/NFS 挂载卷时，OA 会在挂载根写入哨兵文件 `.bipolar-nas-mount.json`；一旦 SMB 断连，哨兵检测失败立即熔断写入，杜绝文件误落到 Mac mini 本机硬盘。

---

## 二、前置检查清单（动手前确认）

| 检查项 | 要求 |
|---|---|
| 内网互通 | 部署 OA 的 Mac mini / 服务器与群晖 `192.168.110.49` 在同一内网，TCP `445` 端口可达 |
| 固定内网 IP | 在公司路由器或群晖 DSM 中固定群晖 IP 为 `192.168.110.49`，防止重启后 IP 漂移 |
| 有线网络 | Mac mini **务必插千兆/2.5G 有线网线**（避免 Wi-Fi 导致大文件上传慢或抖动） |
| 防止休眠 | Mac mini 在「系统设置 → 能耗/显示器」开启**防止自动进入睡眠** |
| 群晖管理员权限 | 可登录 `http://192.168.110.49:5000`（DSM 管理后台）创建专用服务账号 |

---

## 三、第一步：群晖 DSM 侧准备（`192.168.110.49`）

### 3.1 创建 OA 专用服务账号（强烈建议，不要长期用测试号）
1. 登录群晖 DSM → **控制面板 → 用户账号 → 新增**。
2. 用户名建议：`bipolar_oa_svc`（纯英文小写，避免 SMB 跨平台编码问题），设置高强度密码。
3. **权限配置**：
   - 仅授予其对需要接入 OA 的共享文件夹（如 `Bipolar-lab`、`BIPOLAR-2`）的 **「可读写」** 权限；
   - 其他无需 OA 管理的共享文件夹保持「禁止访问」或「无访问权限」。
4. 取消不需要的应用程序权限（仅保留 **SMB** 即可）。

### 3.2 核对 SMB 3.0 安全设置
1. 打开 **控制面板 → 文件服务 → SMB → 高级设置**：
   - **最大 SMB 协议**：`SMB3`
   - **最小 SMB 协议**：`SMB2`（禁用不安全的 SMB1）
   - 确认未开启跨共享宽软链（`wide links`）等非默认选项。

### 3.3 从「员工直连 NAS」平滑收口（正式上线时执行）
> 提示：仅靠 OA 无法阻止员工绕过 OA 直接用电脑连 SMB，因此正式启用 OA 管控后需在群晖收权：
1. **并行试运行期（1 周）**：先保持员工原有直连权限，员工开始体验 OA 网页端「NAS 资料库」与 Agent MCP；
2. **只读过渡期（3–7 天）**：在群晖共享文件夹权限中，把普通员工对受控目录的直连权限降为「只读」；
3. **正式收口**：移除普通员工对受控共享目录的直连 SMB / File Station 权限，仅保留 `bipolar_oa_svc` 与群晖管理员；之后所有日常访问与跨部门借阅统一走 Bipolar OA。

---

## 四、第二步：在 OA 宿主机挂载群晖 NAS

### 方案 A：Mac mini 宿主机（推荐 · 客户现场主方案）

#### 1. 测试网络连通性
在 Mac mini 终端执行：
```bash
nc -z -G 3 192.168.110.49 445 && echo "群晖 SMB 445 端口连通" || echo "无法连接群晖"
```

#### 2. 挂载群晖共享文件夹
- **方式 1（图形界面，推荐，自动保存到钥匙串）**：
  1. 在 Finder 按快捷键 **`Cmd + K`**（前往 → 连接服务器）；
  2. 输入：`smb://192.168.110.49/Bipolar-lab`，点击「连接」；
  3. 输入账号 `bipolar_oa_svc` 和密码，**务必勾选「在我的钥匙串中记住此密码」**；
  4. 挂载成功后路径自动为：`/Volumes/Bipolar-lab`。
  5. 若还需同时接入 `BIPOLAR-2`，重复上述步骤连接 `smb://192.168.110.49/BIPOLAR-2`（路径 `/Volumes/BIPOLAR-2`）。
- **方式 2（命令行测试挂载）**：
  ```bash
  mkdir -p /Volumes/Bipolar-lab
  mount_smbfs "//bipolar_oa_svc@192.168.110.49/Bipolar-lab" /Volumes/Bipolar-lab
  ```
  > 注：如果用户名包含中文（如测试号），命令行需做 URL 编码（例如 `测试号` → `%E6%B5%8B%E8%AF%95%E5%8F%B7`）；正式环境强烈建议使用纯英文账号 `bipolar_oa_svc`。

#### 3. 设置 Mac mini 开机自动挂载
1. 打开 **系统设置 → 通用 → 登录项**；
2. 在「登录时打开」列表点击 **`+`**，选择已挂载的 `/Volumes/Bipolar-lab`（以及 `/Volumes/BIPOLAR-2`）；
3. 配合 **系统设置 → 用户与群组 → 自动登录**（或保持常驻不关机）与**关闭自动休眠**，即可实现停电重启后自动挂回群晖。

#### 4. 验证挂载与读写权限
```bash
mount | grep 192.168.110.49
df -h /Volumes/Bipolar-lab
ls -la /Volumes/Bipolar-lab
```
确认能看到群晖总容量（如 `10Ti`）与目录清单。

---

### 方案 B：Linux 服务器宿主机（Ubuntu / Debian，SMB 3.0）

1. 安装 CIFS 工具并建挂载点：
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
3. 手动挂载测试（务必带 `vers=3.0,noserverino,nounix,iocharset=utf8,soft,actimeo=1`）：
   ```bash
   sudo mount -t cifs //192.168.110.49/Bipolar-lab /mnt/synology \
     -o credentials=/etc/bipolar-nas.creds,vers=3.0,noserverino,nounix,iocharset=utf8,soft,actimeo=1,uid=$(id -u),gid=$(id -g),file_mode=0644,dir_mode=0755
   ```
4. 写入 `/etc/fstab` 实现开机自动挂载：
   ```fstab
   //192.168.110.49/Bipolar-lab /mnt/synology cifs credentials=/etc/bipolar-nas.creds,vers=3.0,noserverino,nounix,iocharset=utf8,soft,actimeo=1,nofail,_netdev 0 0
   ```
   执行 `sudo mount -a` 验证无报错。

> **若使用 Docker Compose 部署**：取消 `docker-compose.yml` 中 `/mnt/synology -> /nas`（必须保留 `propagation: rslave` 防脱挂）的注释，并将 `.env` 设为 `NAS_ALLOWED_ROOTS=/nas`。

---

## 五、第三步：配置 Bipolar OA 环境变量并启动

编辑 `bipolar-oa/.env`（注意：`.env` 绝不提交到 Git）：

```env
# ---------- NAS 文件权限网关 ----------
# Mac mini 示例（挂载多个共享目录时用英文逗号分隔）：
NAS_ALLOWED_ROOTS=/Volumes/Bipolar-lab
# 多卷示例：NAS_ALLOWED_ROOTS=/Volumes/Bipolar-lab,/Volumes/BIPOLAR-2
# Linux 示例：NAS_ALLOWED_ROOTS=/mnt/synology

# 网页单文件上传上限（MB，默认 100，最高 51200 即 50GB）
# 服装设计/视频团队建议设 20480（20GB）或 51200（50GB），大于 16MB 自动走 32MB 分片断点续传
NAS_MAX_UPLOAD_MB=20480

# Agent MCP 单次读取/写入文本上限（KB）
NAS_MAX_AGENT_READ_KB=256
NAS_MAX_AGENT_WRITE_KB=1024
```

> **安全红线提醒**：`NAS_ALLOWED_ROOTS` 必须精确指向共享挂载目录本身（如 `/Volumes/Bipolar-lab`），**严禁**配置为 `/`、`/Volumes`、`DATA_DIR` 或项目代码目录，系统内置双向路径排斥会自动拒绝。

### 重启 Bipolar OA 使配置生效
```bash
cd /path/to/bipolar-oa
npm run build
node dist/server/index.js
```

### 生产内网 HTTPS 反向代理配置要点（如使用 Nginx）
若内网通过 Nginx 给 Mac mini 提供 HTTPS（`PUBLIC_URL=https://oa.company.local`），请在 `location /` 中加入：
```nginx
# 必须大于单分片 32MB，推荐设为 128m
client_max_body_size 128m;
# 关键：关闭反代请求缓冲，让分片与流式上传直接透传给 OA，不占反代磁盘
proxy_request_buffering off;
proxy_read_timeout 300s;
proxy_send_timeout 300s;
```

---

## 六、第四步：在 OA 网页后台登记挂载卷与划分部门目录

使用**老板账号**登录 Bipolar OA（如 `http://127.0.0.1:8787` 或公司内网地址）：

### 6.1 登记挂载卷
1. 左侧菜单进入 **组织与权限 → NAS 权限管理**；
2. 确认顶部横幅显示：**状态「已启用」**、白名单根路径为 `/Volumes/Bipolar-lab`、单文件上传上限为 `20.00 GB`；
3. 切到 **挂载卷管理** 标签页 → 点击 **登记挂载卷**，填入：
   - **挂载卷名称**：`群晖 DS1019+ Bipolar-lab`
   - **挂载协议**：`SMB3 / CIFS`
   - **宿主机挂载路径**：`/Volumes/Bipolar-lab`（自动预填）
   - **群晖 / NAS IP**：`192.168.110.49`
   - **共享目录名**：`Bipolar-lab`
4. 点击确认后，OA 会自动在群晖根写入哨兵 `.bipolar-nas-mount.json`，卡片立即显示 **「在线」** 与实时磁盘总容量 / 剩余空间。

### 6.2 动态绑定部门目录空间（无需改代码）
切回 **目录空间与权限** → 点击 **新建 / 绑定目录空间**，可点 **「浏览挂载卷现有目录」** 直接勾选群晖已有文件夹，也可输入新文件夹名勾选「目录不存在时自动在 NAS 新建」：

| 空间示例 | 绑定群晖目录 | 类型 | 归属部门 | 默认权限 | 敏感空间 | 说明 |
|---|---|---|---|---|---|---|
| 设计部资料库 | `【BIPOLAR】设计部` | 部门空间 | 设计部 | `读写 rw` | 否 | 设计部成员与设计 Agent 读写 |
| 财务机密目录 | `【BIPOLAR】财务部` | 部门空间 | 财务部 | `只读 ro` | **是（勾选）** | 仅老板可授权，需「员工 + Agent」双授权，无权者与管理员均不可见 |
| 线上经营资料 | `电商设计内容交接` | 部门空间 | 线上经营部 | `读写 rw` | 否 | 线上经营部专属 |
| 全公司公共资料 | `company-shared`（可自动新建） | 全公司共享 | 无 | `只读 ro` | 否 | 全员与各部门 Agent 可查阅制度/公共规范 |

> **防穿透铁律**：同一挂载卷下**严禁父子目录重叠**（例如绑定了 `【BIPOLAR】设计部` 就不能再绑定整卷根目录 `/` 或其子目录 `【BIPOLAR】设计部/2024`），防止绕过部门/敏感隔离。

---

## 七、第五步：跨部门权限管理、审批与 Agent MCP 联动

### 7.1 后台手动分配临时 / 永久权限
1. 在 **NAS 权限管理 → 目录空间与权限** 中点击任意空间右侧 **「授权」**；
2. 选择主体类型（**员工 / 整个部门 / 岗位 Agent / 全公司**）与权限级别（`只读 ro` 或 `读写 rw`）；
3. 选择有效期：**长期 / 24 小时 / 7 天 / 30 天 / 自定义日期**，填好授权事由提交即可即时生效；
4. 到期后权限自动失效，也可随时点击 **「立即撤销」**；
5. 如需对某人或某 Agent 单独屏蔽（例如调岗交接期），可在下方 **「显式拒绝名单」** 加入，优先级最高且即时阻断。

### 7.2 员工 Agent 通过 MCP 访问 NAS 与跨部门审批闭环
启用 `NAS_ALLOWED_ROOTS` 后，已接入 OA MCP 的员工 Agent 自动多出 4 个受控工具：

| MCP 工具 | 用途 | 权限与安全边界 |
|---|---|---|
| `nas_list_spaces` | 列出当前 Agent 有权访问的 NAS 空间 | 自动隐藏无权与敏感空间；兼岗 Agent 严格按绑定部门求交不串门 |
| `nas_list_files` | 列出受权空间内目录与文件 | 自动跳过软链接与 `@eaDir` / `#recycle` / `.DS_Store` / `.part` |
| `nas_read_file` | 读取文本资料（需求、文案、JSON、CSV、代码等） | 默认上限 `256 KB`；PSD/PNG/PDF/视频等二进制只返回元信息 |
| `nas_write_file` | 在 `rw` 空间新建或更新文本成果 | 默认上限 `1 MB`；禁止覆写二进制文件；受「全局暂停（G9）」约束 |

- **跨部门申请审批流程**：
  1. 当开发/运营 Agent 需要临时查看设计部资料时，调用 `submit_change_set` 提交 `grant_nas_access` 申请（写明空间 `slug`、`ro/rw`、时长 `durationHours` 与事由）；
  2. 申请进入 OA **「确认中心」**，由老板一键批准后即时生效，到期自动回收；
  3. 全过程所有文件读写、下载与授权变更均写入不可篡改的 **「操作记录（审计日志）」**。

---

## 八、第六步：上线验收测试清单

全部配置完成后，按以下 6 项逐一验收：

1. **挂载卷在线检查**：「NAS 权限管理 → 挂载卷管理」显示 **在线** 且容量与群晖一致；
2. **部门隔离验证**：用设计部员工登录，只能看到设计部和全公司空间，**看不到**财务敏感空间与其他部门空间；
3. **网页小文件上传与安全预览**：上传 `.md`（纯文本预览）、`.png`/`.jpg`（正常内联展示）、`.svg`（强制纯文本展示不执行脚本）；
4. **大文件分片断点续传验证**：上传 > 16 MB（如 40 MB 或 3 GB）大文件，确认出现 **「分片传输」标签、进度条、速率、剩余时间与「取消」按钮**；传输完后校验文件下载正常；
5. **Agent MCP 实测**：让已接入 MCP 的部门 Agent 调用 `nas_list_spaces` 和 `nas_list_files`，验证本部门正常、跨部门与敏感空间被拦截；
6. **脱挂保护演练（可选）**：卸载 SMB 挂载卷后刷新页面，确认状态变为 **「离线（哨兵丢失）」** 且拒绝一切写入；重新挂载后刷新立即恢复在线。

---

## 九、常见问题排查

| 现象 / 报错 | 原因与解决方法 |
|---|---|
| 页面提示 **「挂载卷离线 / 未检测到哨兵文件」** | 宿主机与群晖 `192.168.110.49` 的 SMB 连接断开。重新在 Mac mini（Finder `Cmd+K`）或 Linux（`sudo mount -a`）挂载后刷新页面即可自动恢复。 |
| 报错 **「挂载路径不在 NAS_ALLOWED_ROOTS 白名单范围内」** | 检查 `.env` 中 `NAS_ALLOWED_ROOTS` 路径与登记路径一致，修改 `.env` 后务必**重启 Bipolar OA**。 |
| 报错 **「不允许挂载系统/数据目录」** | 不可把 `/`、`/Volumes`、`DATA_DIR` 或项目代码目录放进白名单，必须使用独立挂载子目录如 `/Volumes/Bipolar-lab`。 |
| 报错 **「存在父子目录重叠」** | 同一挂载卷下不能同时绑定父目录和子目录，请拆分为平级目录空间。 |
| 大文件上传中途网络断开 | **无需手动清理**，网络恢复后重新选择同一个文件上传，系统会自动识别并显示 **「断点续传」**，从已传进度继续上传（会话保留 12 小时）。 |
| 通过 Nginx 反代上传大文件报 `413` | Nginx 默认单请求体上限仅 `1 MB`，按第五节将 `client_max_body_size` 调至 `128m` 并设 `proxy_request_buffering off;` 后重载 Nginx。 |
| 看不到某些隐藏文件或快捷方式 | 网关出于安全考虑自动过滤群晖 `@eaDir`、`#recycle`、`#snapshot`、`.DS_Store`、`Thumbs.db`、`.oa-upload-*.part` 及所有符号链接。 |
