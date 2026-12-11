import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { DraftStore } from "./draft-store.js";

const REPO_ROOT = join(import.meta.dirname, "..");

const SECRET_BODY = "机密正文-备份测试-0xdeadbeef";
const SECRET_SUBJECT = "机密主题-备份测试";
const SECRET_TOKEN = "backup-test-only-token";

function run(script: string, target: string, env: NodeJS.ProcessEnv): { stdout: string; stderr: string } {
  const stdout = execFileSync("sh", [join(REPO_ROOT, "deploy", script), target], {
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
