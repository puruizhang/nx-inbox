#!/bin/sh
# Nx Inbox 在线备份：用 SQLite 的在线备份接口复制账号库与审计库。
# 用法：deploy/backup.sh <目标目录>
# 依赖：仓库根目录的 node_modules（better-sqlite3）；在仓库根目录执行。
# 输出只包含写入的文件路径，不打印任何数据库内容。
set -eu

if [ "$#" -ne 1 ]; then
  echo "用法：backup.sh <目标目录>" >&2
  exit 2
fi

TARGET_DIR=$1
AUTH_DB=${NX_INBOX_AUTH_PATH:-/var/lib/nx-inbox/accounts.sqlite}
AUDIT_DB=${NX_INBOX_AUDIT_PATH:-/var/lib/nx-inbox/audit.sqlite}

mkdir -p "$TARGET_DIR"

node --input-type=commonjs -e '
const path = require("node:path");
const fs = require("node:fs");
const Database = require("better-sqlite3");

const [targetDir, authDb, auditDb] = process.argv.slice(1);
fs.mkdirSync(targetDir, { recursive: true });

async function backupOne(source, destination) {
  if (!fs.existsSync(source)) {
    console.log(`跳过（源文件不存在）：${source}`);
    return;
  }
  const db = new Database(source, { readonly: true });
  try {
    await db.backup(destination);
  } finally {
    db.close();
  }
  console.log(`已备份：${destination}`);
}

(async () => {
  await backupOne(authDb, path.join(targetDir, "accounts.sqlite"));
  await backupOne(auditDb, path.join(targetDir, "audit.sqlite"));
})().catch((error) => {
  console.error(`备份失败：${error && error.message ? error.message : "unknown error"}`);
  process.exit(1);
});
' "$TARGET_DIR" "$AUTH_DB" "$AUDIT_DB"
