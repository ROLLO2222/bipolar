# Bipolar Connector 客户端安装包目录

本目录用于存放 Bipolar OA「客户端下载」页面分发的跨平台安装包与 `manifest.json`（二进制 `.dmg` / `.exe` / `.zip` 体积较大，已由 `.gitignore` 排除出 Git 仓库）。

## 内网部署一键同步安装包
在 `bipolar-oa` 目录下执行以下命令，从 GitHub Release 拉取三端安装包并自动强校验 `SHA-256`、原子替换文件并清理旧版本安装包（优先使用宿主机 `node`，未安装 `node` 时自动回退 `python3`）：

```bash
# 默认拉取 v1.1.0
./scripts/sync-downloads.sh

# 或自动拉取最新 Release（latest）
./scripts/sync-downloads.sh latest
```

## Docker 部署生效说明
`docker-compose.yml` 已将本目录 `./downloads` 以只读方式挂载至容器 `/downloads:ro`。在宿主机同步完成（或手动将构建好的 `manifest.json` 与安装包复制到本目录）后，**宿主机无需重启 Docker 容器**，直接刷新 OA 网页「客户端下载」即可生效。
