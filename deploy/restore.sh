#!/bin/sh
# Nx Inbox 恢复：校验备份清单与完整性后替换运行中的库文件，并清理过期邮件缓存。
# 用法：deploy/restore.sh [--skip-verify] <备份目录>
# 恢复步骤（按 operations.md）：
#   1. 停止 nx-inbox 进程（如 docker compose stop api）
#   2. 执行本脚本（默认强制校验 manifest.json；历史无清单备份可加 --skip-verify）
#   3. 启动进程并检查 /health
#   4. 用原用户登录，核对恢复前的草稿元数据
# 输出只包含文件路径与结果，不打印任何数据库内容。
set -eu

SKIP_VERIFY=0
if [ "$#" -ge 1 ] && [ "$1" = "--skip-verify" ]; then
  SKIP_VERIFY=1
  shift
fi

if [ "$#" -ne 1 ]; then
  echo "用法：restore.sh [--skip-verify] <备份目录>" >&2
  exit 2
fi

case "$1" in
  -*)
    if [ ! -e "$1" ]; then
      echo "用法：restore.sh [--skip-verify] <备份目录>" >&2
      exit 2
    fi
    ;;
esac

BACKUP_DIR=$1
AUTH_DB=${NX_INBOX_AUTH_PATH:-/var/lib/nx-inbox/accounts.sqlite}
AUDIT_DB=${NX_INBOX_AUDIT_PATH:-/var/lib/nx-inbox/audit.sqlite}
CACHE_DB=${NX_INBOX_CACHE_PATH:-}
case "$CACHE_DB" in
  ""|off|disabled)
    CACHE_DB="$(dirname "$AUTH_DB")/mail-cache.sqlite"
    ;;
esac

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
if [ -d "$REPO_ROOT/node_modules" ]; then
  NODE_PATH="$REPO_ROOT/node_modules${NODE_PATH:+:$NODE_PATH}"
  export NODE_PATH
fi

if [ ! -f "$BACKUP_DIR/accounts.sqlite" ] || [ ! -f "$BACKUP_DIR/audit.sqlite" ]; then
  echo "备份目录缺少 accounts.sqlite 或 audit.sqlite：$BACKUP_DIR" >&2
  exit 1
fi

check_not_in_use() {
  for db_base in "$AUTH_DB" "$AUDIT_DB"; do
    for target in "$db_base" "${db_base}-wal" "${db_base}-shm"; do
      [ -e "$target" ] || continue
      if command -v lsof >/dev/null 2>&1; then
        if lsof -n -P -Fp -- "$target" 2>/dev/null | grep -q '^p[0-9]'; then
          echo "恢复失败：目标数据库正被其他进程占用（请先停止 nx-inbox 服务后再恢复）：$target" >&2
          exit 1
        fi
      elif command -v fuser >/dev/null 2>&1; then
        fuser_pids=$(fuser "$target" 2>/dev/null || true)
        if [ -n "$(printf '%s' "$fuser_pids" | tr -d '[:space:]')" ]; then
          echo "恢复失败：目标数据库正被其他进程占用（请先停止 nx-inbox 服务后再恢复）：$target" >&2
          exit 1
        fi
      fi
    done
  done
}

check_not_in_use

node --input-type=commonjs -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

const [backupDir, authDest, auditDest, skipVerifyFlag, cacheDest] = process.argv.slice(1);
const skipVerify = skipVerifyFlag === "1";
const pairs = [
  { name: "accounts.sqlite", src: path.join(backupDir, "accounts.sqlite"), dest: authDest },
  { name: "audit.sqlite", src: path.join(backupDir, "audit.sqlite"), dest: auditDest },
];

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

function ensureSqliteNotBusy(filePath) {
  if (!fs.existsSync(filePath)) return;
  let db;
  try {
    db = new Database(filePath, { fileMustExist: true, timeout: 500 });
    db.pragma("busy_timeout = 500");
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : "";
    const msg = error && error.message ? error.message : String(error);
    if (
      code === "SQLITE_BUSY" ||
      code === "SQLITE_LOCKED" ||
      /SQLITE_BUSY|database is locked/i.test(msg)
    ) {
      throw new Error(`目标数据库正在被占用或锁定（请先停止 nx-inbox 服务后再恢复）：${filePath}`);
    }
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

const staged = [];
const backups = [];
try {
  const manifestPath = path.join(backupDir, "manifest.json");
  if (!skipVerify) {
    if (!fs.existsSync(manifestPath)) {
      throw new Error(
        `备份目录缺少校验清单 manifest.json（若确需恢复无清单旧备份，请传入 --skip-verify）：${manifestPath}`,
      );
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch {
      throw new Error(`备份清单 manifest.json 格式无效：${manifestPath}`);
    }
    for (const item of pairs) {
      const expected = manifest && manifest.files && manifest.files[item.name];
      if (!expected || typeof expected.sha256 !== "string" || typeof expected.bytes !== "number") {
        throw new Error(`备份清单缺少校验条目或字节数：${item.name}`);
      }
      const actualHash = sha256File(item.src);
      const actualBytes = fs.statSync(item.src).size;
      if (actualHash !== expected.sha256 || actualBytes !== expected.bytes) {
        throw new Error(`备份文件校验和或字节长度不匹配：${item.name}`);
      }
    }
  }

  for (const item of pairs) {
    verifyIntegrity(item.src);
  }

  for (const item of pairs) {
    fs.mkdirSync(path.dirname(item.dest), { recursive: true });
    const tmpPath = `${item.dest}.restore.tmp.${process.pid}`;
    fs.copyFileSync(item.src, tmpPath);
    fs.chmodSync(tmpPath, 0o600);
    verifyIntegrity(tmpPath);
    staged.push({ ...item, tmpPath });
  }

  for (const item of staged) {
    ensureSqliteNotBusy(item.dest);
  }

  for (const item of staged) {
    const entry = { dest: item.dest, existed: false, savedFiles: [] };
    for (const suffix of ["", "-wal", "-shm"]) {
      const targetFile = `${item.dest}${suffix}`;
      if (fs.existsSync(targetFile)) {
        if (suffix === "") entry.existed = true;
        const prevFile = `${targetFile}.pre-restore.${process.pid}`;
        fs.copyFileSync(targetFile, prevFile);
        fs.chmodSync(prevFile, 0o600);
        entry.savedFiles.push({ targetFile, prevFile });
      }
    }
    backups.push(entry);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${item.dest}${suffix}`;
      if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
    }
    fs.renameSync(item.tmpPath, item.dest);
    fs.chmodSync(item.dest, 0o600);
  }

  for (const entry of backups) {
    for (const saved of entry.savedFiles) {
      try { fs.unlinkSync(saved.prevFile); } catch {}
    }
  }

  if (cacheDest && cacheDest !== authDest && cacheDest !== auditDest) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const cacheFile = `${cacheDest}${suffix}`;
      if (fs.existsSync(cacheFile)) {
        fs.unlinkSync(cacheFile);
      }
    }
  }
} catch (error) {
  for (const item of staged) {
    try { if (fs.existsSync(item.tmpPath)) fs.unlinkSync(item.tmpPath); } catch {}
  }
  for (const entry of backups) {
    try {
      for (const suffix of ["", "-wal", "-shm"]) {
        const targetFile = `${entry.dest}${suffix}`;
        if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile);
      }
      if (entry.existed) {
        for (const saved of entry.savedFiles) {
          if (fs.existsSync(saved.prevFile)) {
            fs.renameSync(saved.prevFile, saved.targetFile);
          }
        }
      }
    } catch {}
  }
  console.error(`恢复失败：${error && error.message ? error.message : "unknown error"}`);
  process.exit(1);
}
' "$BACKUP_DIR" "$AUTH_DB" "$AUDIT_DB" "$SKIP_VERIFY" "$CACHE_DB"

echo "已恢复账号库：$AUTH_DB"
echo "已恢复审计库：$AUDIT_DB"
echo "已清理过期邮件缓存（若存在）：$CACHE_DB"
echo "下一步：启动进程、检查 /health、用原用户登录核对草稿元数据。"
