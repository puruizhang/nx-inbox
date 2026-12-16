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

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
if [ -d "$REPO_ROOT/node_modules" ]; then
  NODE_PATH="$REPO_ROOT/node_modules${NODE_PATH:+:$NODE_PATH}"
  export NODE_PATH
fi

mkdir -p "$TARGET_DIR"

node --input-type=commonjs -e '
const crypto = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs");
const Database = require("better-sqlite3");

const [targetDir, authDb, auditDb] = process.argv.slice(1);
fs.mkdirSync(targetDir, { recursive: true });

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function verifyIntegrity(filePath) {
  const db = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.pragma("integrity_check");
    const ok = Array.isArray(rows) && rows.length === 1 && rows[0].integrity_check === "ok";
    if (!ok) {
      throw new Error(`integrity_check 失败：${filePath}`);
    }
  } finally {
    db.close();
  }
}

async function backupOne(source, destination) {
  if (!fs.existsSync(source)) {
    throw new Error(`必需的源数据库不存在：${source}`);
  }
  const staged = `${destination}.tmp.${process.pid}`;
  const db = new Database(source, { readonly: true, fileMustExist: true });
  try {
    await db.backup(staged);
  } finally {
    db.close();
  }
  try {
    verifyIntegrity(staged);
    fs.chmodSync(staged, 0o600);
    fs.renameSync(staged, destination);
    fs.chmodSync(destination, 0o600);
  } catch (error) {
    try { fs.unlinkSync(staged); } catch {}
    throw error;
  }
  const stat = fs.statSync(destination);
  console.log(`已备份：${destination}`);
  return { sha256: sha256File(destination), bytes: stat.size };
}

(async () => {
  const authDest = path.join(targetDir, "accounts.sqlite");
  const auditDest = path.join(targetDir, "audit.sqlite");
  const authMeta = await backupOne(authDb, authDest);
  const auditMeta = await backupOne(auditDb, auditDest);
  const manifestPath = path.join(targetDir, "manifest.json");
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    files: {
      "accounts.sqlite": authMeta,
      "audit.sqlite": auditMeta,
    },
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(manifestPath, 0o600);
  console.log(`已校验并写入清单：${manifestPath}`);
})().catch((error) => {
  console.error(`备份失败：${error && error.message ? error.message : "unknown error"}`);
  process.exit(1);
});
' "$TARGET_DIR" "$AUTH_DB" "$AUDIT_DB"
