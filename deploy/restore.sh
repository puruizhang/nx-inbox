#!/bin/sh
# Nx Inbox 恢复：用备份目录里的两个库替换运行中的库文件。
# 用法：deploy/restore.sh <备份目录>
# 恢复步骤（按 operations.md）：
#   1. 停止 nx-inbox 进程（如 docker compose stop api）
#   2. 执行本脚本
#   3. 启动进程并检查 /health
#   4. 用原用户登录，核对恢复前的草稿元数据
# 输出只包含文件路径与结果，不打印任何数据库内容。
set -eu

if [ "$#" -ne 1 ]; then
  echo "用法：restore.sh <备份目录>" >&2
  exit 2
fi

BACKUP_DIR=$1
AUTH_DB=${NX_INBOX_AUTH_PATH:-/var/lib/nx-inbox/accounts.sqlite}
AUDIT_DB=${NX_INBOX_AUDIT_PATH:-/var/lib/nx-inbox/audit.sqlite}

if [ ! -f "$BACKUP_DIR/accounts.sqlite" ] || [ ! -f "$BACKUP_DIR/audit.sqlite" ]; then
  echo "备份目录缺少 accounts.sqlite 或 audit.sqlite：$BACKUP_DIR" >&2
  exit 1
fi

mkdir -p "$(dirname "$AUTH_DB")" "$(dirname "$AUDIT_DB")"
cp "$BACKUP_DIR/accounts.sqlite" "$AUTH_DB"
cp "$BACKUP_DIR/audit.sqlite" "$AUDIT_DB"
echo "已恢复账号库：$AUTH_DB"
echo "已恢复审计库：$AUDIT_DB"
echo "下一步：启动进程、检查 /health、用原用户登录核对草稿元数据。"
