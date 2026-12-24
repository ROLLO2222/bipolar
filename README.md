# Bipolar OA · 企业多 Agent 协同办公平台与桌面连接器

本仓库包含两部分核心交付代码：

- **[`bipolar-oa/`](./bipolar-oa/)**：企业 AI 协同办公服务端与网页端（9 大模块、18 标准页面 + 实时流转看板 + 客户端下载中心 + 12 个 MCP 工具、四维权限隔离、AI 代办原子审批、只追加防篡改审计）。
- **[`bipolar-connector/`](./bipolar-connector/)**：员工电脑跨平台桌面监听连接器（支持 **macOS Apple Silicon M 芯片**、**macOS Intel**、**Windows 64 位**，原生系统托盘 24h 零 Token 常驻监听、开机自启、合盖休眠补拉、系统钥匙串加密令牌，精准唤醒本机 Codex / Claude Code / Antigravity / Pi Agent 指定 Session）。

## 一、快速部署 Bipolar OA（内网服务器 / NAS）

```bash
git clone https://github.com/ROLLO2222/bipolar.git
cd bipolar/bipolar-oa
cp .env.example .env   # 必填 ADMIN_PASSWORD 与 PUBLIC_URL
```

### 同步客户端三端安装包（供员工在「客户端下载」页直接下载）
```bash
./scripts/sync-downloads.sh v1.0.0
```

### 启动服务（二选一）
- **Node 22 直接运行**：
  ```bash
  npm ci && npm run build && npm start
  ```
- **Docker 一键部署**：
  ```bash
  docker compose up -d --build
  ```

## 二、客户端安装包下载

可直接从本仓库 **[Releases (`v1.0.0`)](https://github.com/ROLLO2222/bipolar/releases/tag/v1.0.0)** 获取，或部署后由员工登录 Bipolar OA 在左侧 **「客户端下载」** 页面自动匹配下载：
- `Bipolar-Connector-1.0.0-mac-arm64.dmg`（macOS Apple Silicon M 芯片 · 优先推荐）
- `Bipolar-Connector-1.0.0-mac-x64.dmg`（macOS Intel 芯片）
- `Bipolar-Connector-1.0.0-win-x64-setup.exe`（Windows 64 位安装版）

详细部署与使用文档见 [`bipolar-oa/docs/DEPLOYMENT.md`](./bipolar-oa/docs/DEPLOYMENT.md) 与 [`bipolar-oa/docs/USER-GUIDE.md`](./bipolar-oa/docs/USER-GUIDE.md)。
