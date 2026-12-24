# Bipolar OA 第一版（方案 A）部署运维与验收手册

## 1. 快速启动（开发 / 本地演示）

```bash
cd /Volumes/project/BipolarSystem/bipolar-oa
cp .env.example .env
# 编辑 .env 设置 ADMIN_PASSWORD（至少 8 位）

npm install
# 一键生成服装公司演示数据（含老板/总大脑 + 设计/运营/短视频/财务部 + 羽绒服案例）
npm run seed:demo

# 启动开发服务（默认 http://127.0.0.1:8787）
npm run dev
```

生产构建与启动：

```bash
npm run build
NODE_ENV=production PUBLIC_URL=https://oa.your-corp.local ADMIN_PASSWORD='YourStrongPassword#2026' npm start
```

> 生产安全约束：`NODE_ENV=production` 时必须配置 `https://` 开头的 `PUBLIC_URL`，并由内网 Nginx / Caddy 终止 TLS 后反代到 `127.0.0.1:8787`，后端端口不直接暴露公网。

---

## 2. Docker 生产部署

```bash
cp .env.example .env
# 在 .env 中填入 ADMIN_PASSWORD 与 https:// 开头的 PUBLIC_URL
docker compose up -d --build
```

建议内网反向代理（Caddy 示例）：

```caddyfile
oa.your-corp.local {
  reverse_proxy 127.0.0.1:8787 {
    flush_interval -1
  }
}
```

> 注意：`flush_interval -1`（Nginx 为 `proxy_buffering off;`）用于保障 `/api/stream` SSE 与 `/listen/:key` 长连接不缓冲。

---

## 3. 从旧 `aiConnection` 数据库无损升级

1. **先备份旧库**：停服后复制原 `hub.db` 为 `hub.db.bak`。
2. **拷贝就位**：将旧库拷贝到 `DATA_DIR/bipolar-oa.db`。
3. **启动自动迁移**：设置 `ADMIN_PASSWORD` 启动 `bipolar-oa`，系统在单事务内完成：
   - 保留原有 12 张基础表及历史对话、聊天室与 G1 迁移；
   - 新增 9 张企业 OA 核心表与防篡改审计触发器；
   - 清空旧 `sessions`（强制重新账号登录，杜绝 NULL 回退老板）；
   - 给存量机器令牌与存量项目打上持久 `is_legacy = 1` 隔离标记；
   - 运行 `PRAGMA foreign_key_check` 校验完整性。
4. **安全收尾**：用内置 `admin` 登录后，新建正式老板账号并完成首次改密登录，然后前往 `P37 系统设置` 一键停用内置 `admin`（同步永久撤销所有旧兼容令牌）。

---

## 4. 每日在线备份与恢复演练

### 4.1 定时热备份（保留 30 天）

```bash
chmod +x scripts/backup.sh
# 建议每日凌晨 2:00 写入 crontab，并将 BACKUP_DIR 指向公司内网 NAS 挂载路径
0 2 * * * cd /path/to/bipolar-oa && DB_PATH=./data/bipolar-oa.db BACKUP_DIR=/mnt/nas/bipolar-oa-backups ./scripts/backup.sh >> /var/log/bipolar-oa-backup.log 2>&1
```

也可随时在网页端 `P37 系统设置` 点击「立即触发一次在线热备份」。

### 4.2 恢复演练步骤

1. 停止 `bipolar-oa` 服务；
2. 备份损坏库：`mv data/bipolar-oa.db data/bipolar-oa.db.broken`；
3. 删除残留 WAL：`rm -f data/bipolar-oa.db-wal data/bipolar-oa.db-shm`；
4. 拷回热备份：`cp /mnt/nas/bipolar-oa-backups/bipolar-oa-YYYYMMDD-HHMMSS.db data/bipolar-oa.db`；
5. 启动服务并检查 `/healthz` 与 `P36 操作记录` 数据完整性。

---

## 5. 三款 Agent 客户端接入与实测核验表

在 `P26 我的 Agent` 签发令牌后，系统会自动生成对应三款客户端的即用配置：

| 客户端 | 接入方式 | 核验项 |
|---|---|---|
| **Claude Code** | `claude mcp add --transport http bipolar-oa "<PUBLIC_URL>/mcp" --header "Authorization: Bearer <TOKEN>"` | `list_rooms` / `join` / `start_thread` / `reply` / `/listen` 自动唤醒 |
| **Codex CLI** | `~/.codex/config.toml` 配置 `[mcp_servers.bipolar-oa]` (`url` + `http_headers`) | 9 个基础协作工具 + 开启代办后 3 个代办工具可见性 |
| **Antigravity** | `mcp_config.json` 配置 `mcpServers["bipolar-oa"]` (`serverUrl` + `headers`) | 跨部门协作发言、实名插话接收、分支停用后 401 即时阻断 |

---

## 6. 第一版（方案 A）验收检查表

- [ ] **账号与组织（M01）**：创建 4 部门与员工账号，验证一次性初始密码、首次强制改密、5 次锁 15 分钟、兼岗与最后老板保护；
- [ ] **四维权限与隔离（M02）**：验证 `sysadmin` 未经老板授权无法读业务对话、兼岗 Agent 不跨部门串权、财务部越权访问羽绒服空间被拦截、敏感项目须主人+Agent 双授权；
- [ ] **Agent 身份与令牌（M03）**：验证基础职责说明展示、双令牌共享同一 Agent 身份、撤单令牌不误杀其他设备令牌、管理员不可撤老板令牌；
- [ ] **协作空间与实时流转看板（M04）**：跑通总大脑组局 → 老板批准 → 设计/运营/短视频三部门 Agent 加入与接力 → 员工实名确认快照 → 实时流转看板与浅色/暗夜双主题；
- [ ] **安全限制与即时回收（M05）**：验证 G1–G10 拦截、移出成员写入 `access_denies` 且 `join` 无法自恢复、停用部门分支立刻阻断该分支 Agent 与其他 Agent 写入；
- [ ] **AI 代办与总大脑（M06 / M09）**：验证总大脑提交 `$ref` 变更单强制老板确认、原子审批与初始密码单次展示绝不返 AI；
- [ ] **只追加审计与运维（M14 / M15）**：验证数据库触发器拒绝篡改审计、按角色行级过滤审计查询、热备份与安全停用内置 `admin`。
