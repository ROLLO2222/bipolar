#!/usr/bin/env bash
# 从 GitHub Release 拉取 Bipolar Connector 安装包与 manifest.json 并强校验 SHA-256（P2-4）
set -euo pipefail

TAG="${1:-v1.0.0}"
REPO="${BIPOLAR_RELEASE_REPO:-ROLLO2222/bipolar}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET_DIR="${DOWNLOADS_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)/downloads}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

mkdir -p "$TARGET_DIR"
echo "[sync-downloads] 正在拉取 ${REPO} Release ${TAG} 安装包…"

if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  gh release download "$TAG" --repo "$REPO" --dir "$TMP_DIR" --clobber
else
  API_URL="https://api.github.com/repos/${REPO}/releases/tags/${TAG}"
  CURL_AUTH=()
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    CURL_AUTH=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi
  ASSETS_JSON="$(curl -fsSL "${CURL_AUTH[@]}" -H "Accept: application/vnd.github+json" "$API_URL")"
  node -e '
    const data = JSON.parse(process.argv[1]);
    for (const a of (data.assets || [])) {
      const dl = process.env.GITHUB_TOKEN ? a.url : a.browser_download_url;
      console.log(a.name + "\t" + dl);
    }
  ' "$ASSETS_JSON" | while IFS=$'\t' read -r NAME URL; do
    [ -z "$NAME" ] && continue
    echo "  下载 $NAME …"
    if [ -n "${GITHUB_TOKEN:-}" ]; then
      curl -fsSL "${CURL_AUTH[@]}" -H "Accept: application/octet-stream" -o "$TMP_DIR/$NAME" "$URL"
    else
      curl -fsSL -o "$TMP_DIR/$NAME" "$URL"
    fi
  done
fi

if [ ! -f "$TMP_DIR/manifest.json" ]; then
  echo "错误：Release ${TAG} 缺少 manifest.json。" >&2
  exit 1
fi

# 使用 Node 强校验每个安装包的 SHA-256
node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");
  const tmpDir = process.argv[1];
  const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, "manifest.json"), "utf8"));
  for (const a of (manifest.artifacts || [])) {
    if (!a.filename || path.basename(a.filename) !== a.filename) {
      throw new Error("非法产物文件名: " + String(a.filename));
    }
    if (!a.sha256 || !/^[a-f0-9]{64}$/i.test(a.sha256)) {
      throw new Error("缺少有效的 SHA-256 校验值: " + a.filename);
    }
    const fp = path.join(tmpDir, a.filename);
    if (!fs.existsSync(fp)) throw new Error("缺少产物文件: " + a.filename);
    const actual = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
    if (actual !== a.sha256.toLowerCase()) {
      throw new Error(`SHA-256 校验失败 (${a.filename}): 期望 ${a.sha256}, 实际 ${actual}`);
    }
    console.log("  ✓ SHA-256 校验通过:", a.filename);
  }
' "$TMP_DIR"

cp -f "$TMP_DIR"/* "$TARGET_DIR"/
echo "[sync-downloads] 全部安装包已校验并落入 ${TARGET_DIR}"
