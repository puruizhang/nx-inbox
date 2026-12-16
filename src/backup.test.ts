import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { DraftStore } from "./draft-store.js";

const REPO_ROOT = join(import.meta.dirname, "..");

const SECRET_BODY = "机密正文-备份测试-0xdeadbeef";
const SECRET_SUBJECT = "机密主题-备份测试";
const SECRET_TOKEN = "backup-test-only-token";

function run(script: string, args: string | string[], env: NodeJS.ProcessEnv): { stdout: string; stderr: string } {
  const argv = Array.isArray(args) ? args : [args];
  const stdout = execFileSync("sh", [join(REPO_ROOT, "deploy", script), ...argv], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return { stdout, stderr: "" };
}

test("backup and restore round-trip preserves drafts and audit without leaking content", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-backup-"));
  const dataDir = join(directory, "data");
  const backupDir = join(directory, "backup");
  const authPath = join(dataDir, "accounts.sqlite");
  const auditPath = join(dataDir, "audit.sqlite");
  const env = { NX_INBOX_AUTH_PATH: authPath, NX_INBOX_AUDIT_PATH: auditPath };

  try {
    const store = await DraftStore.open(authPath, Buffer.alloc(32, 3));
    const draft = store.createDraft({
      owner: "user-a",
      input: {
        mailboxId: "box-1",
        to: ["dest@example.test"],
        cc: [],
        bcc: [],
        subject: SECRET_SUBJECT,
        text: SECRET_BODY,
      },
      idempotencyKey: "backup-op-1",
      now: new Date("2026-11-30T09:00:00.000Z"),
      dryRun: true,
    });
    store.close();
    const auditDb = new Database(auditPath);
    auditDb.exec(
      "CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, tool TEXT NOT NULL, actor TEXT NOT NULL, metadata TEXT NOT NULL)",
    );
    auditDb
      .prepare("INSERT INTO audit (at, action, tool, actor, metadata) VALUES (?, ?, ?, ?, ?)")
      .run("2026-11-30T09:00:00.000Z", "draft_prepared", "prepare_draft", "user-a", `{"draftId":"${draft.draftId}"}`);
    auditDb.close();

    const backup = run("backup.sh", backupDir, env);
    assert.equal(backup.stderr, "");
    for (const secret of [SECRET_BODY, SECRET_SUBJECT, SECRET_TOKEN]) {
      assert.equal(backup.stdout.includes(secret), false);
    }
    assert.match(backup.stdout, /accounts\.sqlite/);
    assert.match(backup.stdout, /audit\.sqlite/);

    writeFileSync(authPath, "corrupted".repeat(64));
    rmSync(auditPath);
    const restore = run("restore.sh", backupDir, env);
    assert.equal(restore.stderr, "");
    for (const secret of [SECRET_BODY, SECRET_SUBJECT, SECRET_TOKEN]) {
      assert.equal(restore.stdout.includes(secret), false);
    }

    const reopened = await DraftStore.open(authPath, Buffer.alloc(32, 3));
    const snapshot = reopened.getDraft("user-a", draft.draftId, new Date("2026-11-30T09:01:00.000Z"));
    assert.ok(snapshot, "restored draft missing");
    assert.equal(snapshot.id, draft.draftId);
    assert.equal(snapshot.status, "prepared");
    assert.equal(snapshot.text, SECRET_BODY);
    reopened.close();

    const restoredAudit = new Database(auditPath);
    const actions = restoredAudit.prepare("SELECT action FROM audit").all() as Array<{ action: string }>;
    restoredAudit.close();
    assert.deepEqual(actions.map((row) => row.action), ["draft_prepared"]);

    const rawAccounts = readFileSync(authPath);
    assert.equal(rawAccounts.includes(Buffer.from(SECRET_BODY, "utf8")), false);
    assert.equal(rawAccounts.includes(Buffer.from(SECRET_SUBJECT, "utf8")), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("restore creates separate missing auth and audit parent directories", () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-restore-dirs-"));
  try {
    const sourceEnv = { NX_INBOX_AUTH_PATH: join(directory, "accounts.sqlite"), NX_INBOX_AUDIT_PATH: join(directory, "audit.sqlite") };
    for (const path of Object.values(sourceEnv)) {
      const db = new Database(path);
      db.exec("CREATE TABLE evidence (value TEXT); INSERT INTO evidence VALUES ('preserved')");
      db.close();
    }
    const backupDir = join(directory, "backup");
    run("backup.sh", backupDir, sourceEnv);
    const targetEnv = { NX_INBOX_AUTH_PATH: join(directory, "restored-auth", "accounts.sqlite"), NX_INBOX_AUDIT_PATH: join(directory, "independent-audit", "nested", "audit.sqlite") };
    run("restore.sh", backupDir, targetEnv);
    for (const path of Object.values(targetEnv)) {
      const db = new Database(path, { readonly: true, fileMustExist: true });
      try { assert.deepEqual(db.prepare("SELECT value FROM evidence").all(), [{ value: "preserved" }]); }
      finally { db.close(); }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("backup and restore scripts reject missing arguments and missing backup files", () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-backup-args-"));
  try {
    assert.throws(
      () => execFileSync("sh", [join(REPO_ROOT, "deploy", "backup.sh")], { cwd: REPO_ROOT, encoding: "utf8" }),
      /用法：backup\.sh/,
    );
    assert.throws(
      () => execFileSync("sh", [join(REPO_ROOT, "deploy", "restore.sh"), join(directory, "missing")], { cwd: REPO_ROOT, encoding: "utf8" }),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("backup fails non-zero when a required DB is missing, writes 0600 manifest, and restore rejects tampered backups and cleans stale WAL/SHM", () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-backup-hardened-"));
  try {
    const authPath = join(directory, "live", "accounts.sqlite");
    const auditPath = join(directory, "live", "audit.sqlite");
    const env = { NX_INBOX_AUTH_PATH: authPath, NX_INBOX_AUDIT_PATH: auditPath };

    assert.throws(
      () => run("backup.sh", join(directory, "missing-src-backup"), env),
      /必需的源数据库不存在/,
    );

    mkdirSync(join(directory, "live"), { recursive: true });
    const db1 = new Database(authPath);
    db1.pragma("journal_mode = WAL");
    db1.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('v1')");
    db1.close();
    const db2 = new Database(auditPath);
    db2.pragma("journal_mode = WAL");
    db2.exec("CREATE TABLE a (v TEXT); INSERT INTO a VALUES ('a1')");
    db2.close();

    const backupDir = join(directory, "backup-ok");
    run("backup.sh", backupDir, env);
    const manifestPath = join(backupDir, "manifest.json");
    assert.equal(existsSync(manifestPath), true);
    assert.equal(statSync(manifestPath).mode & 0o777, 0o600);
    assert.equal(statSync(join(backupDir, "accounts.sqlite")).mode & 0o777, 0o600);

    const liveDb = new Database(authPath);
    liveDb.exec("UPDATE t SET v = 'live-modified'");
    liveDb.close();
    writeFileSync(`${authPath}-wal`, "stale-wal-bytes");
    writeFileSync(`${authPath}-shm`, "stale-shm-bytes");

    const tamperedDir = join(directory, "backup-tampered");
    run("backup.sh", tamperedDir, env);
    writeFileSync(join(tamperedDir, "accounts.sqlite"), "corrupt-data".repeat(16));
    assert.throws(() => run("restore.sh", tamperedDir, env));

    const stillLive = new Database(authPath, { readonly: true });
    try {
      assert.deepEqual(stillLive.prepare("SELECT v FROM t").all(), [{ v: "live-modified" }]);
    } finally {
      stillLive.close();
    }

    run("restore.sh", backupDir, env);
    assert.equal(existsSync(`${authPath}-wal`), false);
    assert.equal(existsSync(`${authPath}-shm`), false);
    const restored = new Database(authPath, { readonly: true });
    try {
      assert.deepEqual(restored.prepare("SELECT v FROM t").all(), [{ v: "v1" }]);
    } finally {
      restored.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("restore requires manifest.json by default, allows --skip-verify for legacy backups, and cleans stale mail-cache files", () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-restore-manifest-cache-"));
  try {
    const liveDir = join(directory, "live");
    mkdirSync(liveDir, { recursive: true });
    const authPath = join(liveDir, "accounts.sqlite");
    const auditPath = join(liveDir, "audit.sqlite");
    const defaultCachePath = join(liveDir, "mail-cache.sqlite");
    const customCachePath = join(directory, "custom-cache.sqlite");
    const env = { NX_INBOX_AUTH_PATH: authPath, NX_INBOX_AUDIT_PATH: auditPath };

    const db1 = new Database(authPath);
    db1.exec("CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('legacy-v1')");
    db1.close();
    const db2 = new Database(auditPath);
    db2.exec("CREATE TABLE logs (entry TEXT); INSERT INTO logs VALUES ('log-v1')");
    db2.close();

    const legacyBackupDir = join(directory, "legacy-backup");
    run("backup.sh", legacyBackupDir, env);
    rmSync(join(legacyBackupDir, "manifest.json"));

    const liveDb = new Database(authPath);
    liveDb.exec("UPDATE items SET name = 'live-dirty'");
    liveDb.close();

    // Create stale default and custom cache DB + WAL/SHM sidecars
    for (const cacheBase of [defaultCachePath, customCachePath]) {
      writeFileSync(cacheBase, "stale-cache");
      writeFileSync(`${cacheBase}-wal`, "stale-cache-wal");
      writeFileSync(`${cacheBase}-shm`, "stale-cache-shm");
    }

    assert.throws(
      () => run("restore.sh", legacyBackupDir, env),
      /manifest\.json/,
    );
    // Cache should not be touched when restore fails
    assert.equal(existsSync(defaultCachePath), true);

    const skipped = run("restore.sh", ["--skip-verify", legacyBackupDir], env);
    assert.equal(skipped.stderr, "");
    assert.equal(existsSync(defaultCachePath), false);
    assert.equal(existsSync(`${defaultCachePath}-wal`), false);
    assert.equal(existsSync(`${defaultCachePath}-shm`), false);

    const restored = new Database(authPath, { readonly: true });
    try {
      assert.deepEqual(restored.prepare("SELECT name FROM items").all(), [{ name: "legacy-v1" }]);
    } finally {
      restored.close();
    }

    // Also verify NX_INBOX_CACHE_PATH override is cleaned on restore
    const manifestBackupDir = join(directory, "manifest-backup");
    run("backup.sh", manifestBackupDir, env);
    run("restore.sh", manifestBackupDir, { ...env, NX_INBOX_CACHE_PATH: customCachePath });
    assert.equal(existsSync(customCachePath), false);
    assert.equal(existsSync(`${customCachePath}-wal`), false);
    assert.equal(existsSync(`${customCachePath}-shm`), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("restore refuses to overwrite when another process holds or locks target DB", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-restore-locked-"));
  const authPath = join(directory, "live", "accounts.sqlite");
  const auditPath = join(directory, "live", "audit.sqlite");
  const env = { NX_INBOX_AUTH_PATH: authPath, NX_INBOX_AUDIT_PATH: auditPath };

  mkdirSync(join(directory, "live"), { recursive: true });
  const db1 = new Database(authPath);
  db1.exec("CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('before-lock')");
  db1.close();
  const db2 = new Database(auditPath);
  db2.exec("CREATE TABLE logs (entry TEXT); INSERT INTO logs VALUES ('log-1')");
  db2.close();

  const backupDir = join(directory, "backup");
  run("backup.sh", backupDir, env);

  const liveUpdate = new Database(authPath);
  liveUpdate.exec("UPDATE items SET name = 'held-by-live-process'");
  liveUpdate.close();

  const holder = spawn(
    process.execPath,
    [
      "-e",
      `const Database = require("better-sqlite3");
       const db = new Database(process.argv[1]);
       db.exec("BEGIN EXCLUSIVE");
       process.stdout.write("LOCKED\\n");
       setInterval(() => {}, 1000);`,
      authPath,
    ],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for lock holder")), 5000);
      let out = "";
      holder.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("LOCKED")) {
          clearTimeout(timer);
          resolve();
        }
      });
      holder.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`lock holder exited early with ${code}`));
      });
    });

    assert.throws(
      () => run("restore.sh", backupDir, env),
      /占用|锁定/,
    );
  } finally {
    holder.kill("SIGKILL");
    await new Promise<void>((resolve) => {
      holder.once("exit", () => resolve());
      setTimeout(resolve, 1000);
    });
    const afterDb = new Database(authPath, { readonly: true });
    try {
      assert.deepEqual(afterDb.prepare("SELECT name FROM items").all(), [{ name: "held-by-live-process" }]);
    } finally {
      afterDb.close();
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
