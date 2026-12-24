#!/usr/bin/env bash
# Bipolar Agent OA · SQLite 每日在线热备份脚本（默认保留 30 天，支持同步至内网 NAS）
set -euo pipefail

DB_PATH="${DB_PATH:-./data/bipolar-oa.db}"
BACKUP_DIR="${BACKUP_DIR:-./data/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT_FILE="${BACKUP_DIR}/bipolar-oa-${STAMP}.db"

if [ ! -f "$DB_PATH" ]; then
  echo "[backup] 错误：未找到数据库文件 $DB_PATH" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"

# 使用 sqlite3 在线 .backup 生成一致性热快照（兼容 WAL 模式，无需停服）
sqlite3 "$DB_PATH" ".timeout 5000" ".backup '${OUT_FILE}'"

# 立即校验备份文件完整性
CHECK="$(sqlite3 "$OUT_FILE" "PRAGMA integrity_check;")"
if [ "$CHECK" != "ok" ]; then
  echo "[backup] 错误：备份完整性校验失败：$CHECK" >&2
  rm -f "$OUT_FILE"
  exit 1
fi

# 校验通过后同步登记到 settings.last_backup，便于 P37 系统设置展示定时备份状态（Codex #16）
TS_MS="$(( $(date +%s) * 1000 ))"
ESC_PATH="$(printf '%s' "$OUT_FILE" | sed "s/'/''/g")"
sqlite3 "$DB_PATH" ".timeout 5000" \
  "INSERT INTO settings(key, value) VALUES('last_backup', '{\"ts\":${TS_MS},\"path\":\"${ESC_PATH}\",\"source\":\"scheduled\"}') ON CONFLICT(key) DO UPDATE SET value = excluded.value;"

# 自动清理超过保留天数的历史备份
find "$BACKUP_DIR" -type f -name 'bipolar-oa-*.db' -mtime "+${RETENTION_DAYS}" -delete

echo "[backup] 备份成功并校验通过：$OUT_FILE（保留最近 ${RETENTION_DAYS} 天）"
