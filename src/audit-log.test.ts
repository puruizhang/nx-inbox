import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AuditLog } from "./audit-log.js";

test("audit list is scoped to one actor and drops body, subject, tokens and passwords", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-audit-"));
  const log = await AuditLog.open(join(directory, "audit.sqlite"));
  try {
    log.write({
      at: "2026-12-01T00:00:00.000Z",
      action: "send_rejected",
      tool: "send",
      actor: "user-a",
      metadata: JSON.stringify({
        draftId: "draft_a",
        mailboxId: "box-a",
        reason: "leftover_placeholder",
        to: ["secret-recipient@example.test"],
        subject: "机密主题",
        text: "机密正文 {name}",
        token: "sekret-token",
        password: "sekret-password",
      }),
    });
    log.write({
      at: "2026-12-01T00:05:00.000Z",
      action: "message_read",
      tool: "read",
      actor: "user-b",
      metadata: JSON.stringify({ messageId: "m-b", mailboxId: "box-b" }),
    });
    log.write({
      at: "2026-12-01T00:06:00.000Z",
      action: "draft_prepared",
      tool: "prepare_draft",
      actor: "user-a",
      metadata: JSON.stringify({ draftId: "draft_new", mailboxId: "box-a" }),
    });

    const own = log.list({ actor: "user-a", limit: 100 });
    assert.deepEqual(own.map((row) => row.action), ["draft_prepared", "send_rejected"]);
    assert.equal(JSON.stringify(own).includes("机密"), false);
    assert.equal(JSON.stringify(own).includes("sekret"), false);
    assert.equal(JSON.stringify(own).includes("secret-recipient"), false);
    assert.equal(JSON.stringify(own).includes("{name}"), false);
    assert.deepEqual(own[1], {
      at: "2026-12-01T00:00:00.000Z",
      action: "send_rejected",
      tool: "send",
      actor: "user-a",
      mailboxId: "box-a",
      draftId: "draft_a",
      reason: "leftover_placeholder",
    });

    const filtered = log.list({
      actor: "user-a",
      action: "draft_prepared",
      since: "2026-12-01T00:05:30.000Z",
      before: "2026-12-01T00:07:00.000Z",
      limit: 100,
    });
    assert.deepEqual(filtered.map((row) => row.draftId), ["draft_new"]);
    assert.deepEqual(log.list({ actor: "user-b", limit: 100 }).map((row) => row.actor), ["user-b"]);
    assert.deepEqual(
      log.list({ limit: 100 }).map((row) => row.actor),
      ["user-a", "user-b", "user-a"],
    );
  } finally {
    log.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
