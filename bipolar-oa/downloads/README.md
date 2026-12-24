# Bipolar Connector 客户端安装包目录

本目录用于存放 Bipolar OA「客户端下载」页面分发的跨平台安装包与 `manifest.json`（二进制 `.dmg` / `.exe` / `.zip` 体积较大，已由 `.gitignore` 排除出 Git 仓库）。

## 内网部署一键同步安装包
执行以下命令从 GitHub Release 拉取最新三端安装包并自动校验 `SHA-256`：
```bash
./scripts/sync-downloads.sh v1.0.0
```
或直接将构建好的 `manifest.json` 与安装包复制到本目录（Docker 部署映射至 `/downloads:ro`），刷新网页即可下载。
