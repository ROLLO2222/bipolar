#!/usr/bin/env bash
# 从 GitHub Release 拉取 Bipolar Connector 安装包与 manifest.json 并强校验 SHA-256（P2-4）
set -euo pipefail

TAG="${1:-v1.1.0}"
REPO="${BIPOLAR_RELEASE_REPO:-ROLLO2222/bipolar}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET_DIR="${DOWNLOADS_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)/downloads}"
TMP_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "$TMP_DIR"
  if [ -d "${TARGET_DIR:-}" ]; then
    local stale
    for stale in "$TARGET_DIR"/.*.tmp.$$; do
      if [ -e "$stale" ]; then
        rm -f "$stale"
      fi
    done
  fi
}
trap cleanup EXIT

# 优先使用宿主机 node，未安装 node 时自动回退 python3（macOS / 主流 Linux 均内置）
if command -v node >/dev/null 2>&1; then
  SCRIPT_RUNTIME="node"
elif command -v python3 >/dev/null 2>&1; then
  SCRIPT_RUNTIME="python3"
else
  echo "错误：宿主机未检测到 node 或 python3，无法解析 Release 清单并校验 SHA-256。" >&2
  exit 1
fi

# 从 stdin 解析 GitHub Release JSON，输出 "<资产文件名>\t<下载地址>"
parse_release_assets() {
  local use_token="$1"
  if [ "$SCRIPT_RUNTIME" = "node" ]; then
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const useToken = process.argv[1] === "1";
      const data = JSON.parse(fs.readFileSync(0, "utf8"));
      for (const a of (data.assets || [])) {
        const name = a && a.name;
        const dl = useToken ? (a && a.url) : (a && a.browser_download_url);
        if (
          typeof name !== "string" ||
          !name ||
          path.basename(name) !== name ||
          name === "." ||
          name === ".." ||
          /[\/\\\r\n\t]/.test(name)
        ) {
          throw new Error("非法 Release 资产文件名: " + String(name));
        }
        if (typeof dl !== "string" || !dl || /[\r\n\t]/.test(dl)) {
          throw new Error("缺少有效的 Release 资产下载地址: " + name);
        }
        console.log(name + "\t" + dl);
      }
    ' "$use_token"
  else
    python3 -c '
import json
import os
import sys

use_token = len(sys.argv) > 1 and sys.argv[1] == "1"
data = json.load(sys.stdin)
assets = data.get("assets") if isinstance(data, dict) else None
for a in (assets or []):
    name = a.get("name") if isinstance(a, dict) else None
    dl = (a.get("url") if use_token else a.get("browser_download_url")) if isinstance(a, dict) else None
    if (
        not isinstance(name, str)
        or not name
        or os.path.basename(name) != name
        or name in (".", "..")
        or any(ch in name for ch in ("/", "\\", "\r", "\n", "\t"))
    ):
        raise SystemExit(f"非法 Release 资产文件名: {name!r}")
    if not isinstance(dl, str) or not dl or any(ch in dl for ch in ("\r", "\n", "\t")):
        raise SystemExit(f"缺少有效的 Release 资产下载地址: {name}")
    print(f"{name}\t{dl}")
' "$use_token"
  fi
}

# 校验 manifest.json 与全部产物 SHA-256（流式分块哈希，防路径穿越），并将通过校验的产物文件名写入列表文件
verify_manifest_and_artifacts() {
  local tmp_dir="$1"
  local verified_list="$2"
  if [ "$SCRIPT_RUNTIME" = "node" ]; then
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const crypto = require("node:crypto");

      function sha256File(filePath) {
        const hash = crypto.createHash("sha256");
        const fd = fs.openSync(filePath, "r");
        const buf = Buffer.allocUnsafe(1024 * 1024);
        try {
          let bytesRead;
          while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
            hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
          }
        } finally {
          fs.closeSync(fd);
        }
        return hash.digest("hex");
      }

      const tmpDir = process.argv[1];
      const verifiedListPath = process.argv[2];
      const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, "manifest.json"), "utf8"));
      const artifacts = manifest && manifest.artifacts;
      if (!Array.isArray(artifacts) || artifacts.length === 0) {
        throw new Error("manifest.json 缺少有效的 artifacts 列表");
      }

      const verified = [];
      const seen = new Set();
      for (const a of artifacts) {
        const fn = a && a.filename;
        if (
          typeof fn !== "string" ||
          !fn ||
          path.basename(fn) !== fn ||
          fn === "." ||
          fn === ".." ||
          fn === "manifest.json" ||
          fn === "README.md" ||
          /[\/\\\r\n\0]/.test(fn)
        ) {
          throw new Error("非法产物文件名: " + String(fn));
        }
        const sha = a && a.sha256;
        if (typeof sha !== "string" || !/^[a-f0-9]{64}$/i.test(sha)) {
          throw new Error("缺少有效的 SHA-256 校验值: " + fn);
        }
        const fp = path.join(tmpDir, fn);
        if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
          throw new Error("缺少产物文件: " + fn);
        }
        const actual = sha256File(fp);
        if (actual !== sha.toLowerCase()) {
          throw new Error(`SHA-256 校验失败 (${fn}): 期望 ${sha}, 实际 ${actual}`);
        }
        console.log("  ✓ SHA-256 校验通过:", fn);
        if (!seen.has(fn)) {
          seen.add(fn);
          verified.push(fn);
        }
      }
      fs.writeFileSync(verifiedListPath, verified.join("\n") + "\n", "utf8");
    ' "$tmp_dir" "$verified_list"
  else
    python3 -c '
import hashlib
import json
import os
import re
import sys

HEX64_RE = re.compile(r"[a-fA-F0-9]{64}")

def sha256_file(file_path):
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()

tmp_dir = sys.argv[1]
verified_list_path = sys.argv[2]
manifest_path = os.path.join(tmp_dir, "manifest.json")
with open(manifest_path, "r", encoding="utf-8") as mf:
    manifest = json.load(mf)

artifacts = manifest.get("artifacts") if isinstance(manifest, dict) else None
if not isinstance(artifacts, list) or len(artifacts) == 0:
    raise SystemExit("manifest.json 缺少有效的 artifacts 列表")

verified = []
seen = set()
for a in artifacts:
    fn = a.get("filename") if isinstance(a, dict) else None
    if (
        not isinstance(fn, str)
        or not fn
        or os.path.basename(fn) != fn
        or fn in (".", "..", "manifest.json", "README.md")
        or any(ch in fn for ch in ("/", "\\", "\r", "\n", "\0"))
    ):
        raise SystemExit(f"非法产物文件名: {fn!r}")
    sha = a.get("sha256") if isinstance(a, dict) else None
    if not isinstance(sha, str) or not HEX64_RE.fullmatch(sha):
        raise SystemExit(f"缺少有效的 SHA-256 校验值: {fn}")
    fp = os.path.join(tmp_dir, fn)
    if not os.path.isfile(fp):
        raise SystemExit(f"缺少产物文件: {fn}")
    actual = sha256_file(fp)
    if actual != sha.lower():
        raise SystemExit(f"SHA-256 校验失败 ({fn}): 期望 {sha}, 实际 {actual}")
    print(f"  ✓ SHA-256 校验通过: {fn}")
    if fn not in seen:
        seen.add(fn)
        verified.append(fn)

with open(verified_list_path, "w", encoding="utf-8") as out:
    out.write("\n".join(verified) + "\n")
' "$tmp_dir" "$verified_list"
  fi
}

mkdir -p "$TARGET_DIR"
echo "[sync-downloads] 正在拉取 ${REPO} Release ${TAG} 安装包（校验运行时: ${SCRIPT_RUNTIME}）…"

if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  if [ "$TAG" = "latest" ]; then
    # gh 不传 tag 下载 latest 时要求显式指定 --pattern
    gh release download --repo "$REPO" --dir "$TMP_DIR" --clobber --pattern '*'
  else
    gh release download "$TAG" --repo "$REPO" --dir "$TMP_DIR" --clobber
  fi
else
  if [ "$TAG" = "latest" ]; then
    API_URL="https://api.github.com/repos/${REPO}/releases/latest"
  else
    API_URL="https://api.github.com/repos/${REPO}/releases/tags/${TAG}"
  fi
  CURL_AUTH=()
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    CURL_AUTH=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi
  ASSETS_JSON="$(curl -fsSL ${CURL_AUTH[@]+"${CURL_AUTH[@]}"} -H "Accept: application/vnd.github+json" "$API_URL")"
  ASSETS_TSV="$TMP_DIR/.assets.tsv"
  printf '%s' "$ASSETS_JSON" | parse_release_assets "${GITHUB_TOKEN:+1}" > "$ASSETS_TSV"
  while IFS=$'\t' read -r NAME URL; do
    [ -z "$NAME" ] && continue
    echo "  下载 $NAME …"
    if [ -n "${GITHUB_TOKEN:-}" ]; then
      curl -fsSL ${CURL_AUTH[@]+"${CURL_AUTH[@]}"} -H "Accept: application/octet-stream" -o "$TMP_DIR/$NAME" "$URL"
    else
      curl -fsSL -o "$TMP_DIR/$NAME" "$URL"
    fi
  done < "$ASSETS_TSV"
fi

if [ ! -f "$TMP_DIR/manifest.json" ]; then
  echo "错误：Release ${TAG} 缺少 manifest.json。" >&2
  exit 1
fi

VERIFIED_LIST="$TMP_DIR/.verified_artifacts"
verify_manifest_and_artifacts "$TMP_DIR" "$VERIFIED_LIST"

# 无损三步原子落盘：
# 1. 先逐个将 manifest.json 中登记的产物复制到同目录临时文件再原子重命名，避免只读挂载读到半截文件
while IFS= read -r fn; do
  [ -z "$fn" ] && continue
  tmp_target="$TARGET_DIR/.${fn}.tmp.$$"
  cp -f "$TMP_DIR/$fn" "$tmp_target"
  chmod a+r "$tmp_target" 2>/dev/null || true
  mv -f "$tmp_target" "$TARGET_DIR/$fn"
done < "$VERIFIED_LIST"

# 2. 再原子替换 manifest.json，确保页面切换至新版本清单时所有安装包已完整就位
tmp_manifest="$TARGET_DIR/.manifest.json.tmp.$$"
cp -f "$TMP_DIR/manifest.json" "$tmp_manifest"
chmod a+r "$tmp_manifest" 2>/dev/null || true
mv -f "$tmp_manifest" "$TARGET_DIR/manifest.json"

# 3. 最后清理不在本次 manifest.json 产物名单中的旧版安装包及残留 .tmp.*（完整保留 README.md）
for old in \
  "$TARGET_DIR"/Bipolar-Connector-*.dmg \
  "$TARGET_DIR"/Bipolar-Connector-*.exe \
  "$TARGET_DIR"/Bipolar-Connector-*.zip; do
  [ -e "$old" ] || continue
  base="$(basename "$old")"
  if [ "$base" = "README.md" ] || [ "$base" = "manifest.json" ]; then
    continue
  fi
  if ! grep -Fqx -- "$base" "$VERIFIED_LIST"; then
    rm -f "$old"
    echo "  清理旧版安装包: $base"
  fi
done

for stale in \
  "$TARGET_DIR"/.*.tmp.* \
  "$TARGET_DIR"/*.tmp.* \
  "$TARGET_DIR"/.tmp.*; do
  [ -e "$stale" ] || continue
  [ -f "$stale" ] || continue
  base="$(basename "$stale")"
  if [ "$base" = "README.md" ] || [ "$base" = "manifest.json" ]; then
    continue
  fi
  if ! grep -Fqx -- "$base" "$VERIFIED_LIST"; then
    rm -f "$stale"
    echo "  清理残留临时文件: $base"
  fi
done

echo "[sync-downloads] 全部安装包已校验并原子落入 ${TARGET_DIR}"
