import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import {
  DraftStore,
  DraftStoreUnavailableError,
  DraftValidationError,
  IdempotencyConflictError,
  type DraftSnapshot,
} from "./draft-store.js";
import { sanitizeAuditMetadata } from "./server.js";

const KEY = Buffer.alloc(32, 7);

test("recipient validation rejects blanks, malformed addresses and header injection in every recipient field", async () => {
  const store = await DraftStore.open(":memory:", KEY);
  const create = (input: ReturnType<typeof baseInput>) => store.createDraft({ owner: "user-a", input, idempotencyKey: "", now: new Date(), dryRun: true });
  try {
    assert.throws(() => create({ ...baseInput(), to: ["   ", ""] }), DraftValidationError);
    for (const field of ["to", "cc", "bcc"] as const) {
      for (const address of ["a@example.test\r\nBcc: evil@example.test", "a@example.test\n", "a@example.test\r", "a\0@example.test", "forged", "a@@example.test", "a@example.test, evil@example.test", "a..b@example.test", "a@-example.test"]) {
        assert.throws(() => create({ ...baseInput(), [field]: [address] }), DraftValidationError, `${field}: ${JSON.stringify(address)}`);
      }
    }
    const to = ["Alice <alice@example.test>", '"Doe, Jane" <jane+tag@example.test>', "  simple@example.test  "];
    const created = create({ ...baseInput(), to, cc: [""], bcc: ["Other <other@example.test>"] });
    assert.deepEqual(store.getDraft("user-a", created.draftId, new Date())?.to, to.map((value) => value.trim()).sort());
  } finally { store.close(); }
});

test("beginSend atomically rechecks duplicate and connection quota across database handles", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-atomic-"));
  const path = join(directory, "drafts.sqlite");
  const first = await DraftStore.open(path, KEY);
  const second = await DraftStore.open(path, KEY);
  const now = new Date("2026-11-30T09:00:00Z");
  const checks = { duplicateSince: now, quotaSince: now, hourlyLimit: 1, mailboxKey: "a-one" };
  const create = (owner: string, subject: string) => first.createDraft({ owner, input: { ...baseInput(), subject }, idempotencyKey: "", now, dryRun: false }).draftId;
  try {
    const one = create("a", "Same");
    const duplicate = create("a", "Same");
    const shared = create("b", "Different");
    assert.equal(second.hasRecentExactDuplicate("a", duplicate, now), false);
    assert.equal(second.submissionsSinceMailbox("a-one", now), 0);
    assert.deepEqual(first.beginSend("a", one, now, checks), { kind: "begin" });
    assert.deepEqual(second.beginSend("a", duplicate, now, checks), { kind: "duplicate" });
    assert.deepEqual(second.beginSend("b", shared, now, checks), { kind: "quota-exceeded" });
    assert.equal(second.submissionsSince("a", new Date(now.getTime() + 3600000)), 1);
    first.abortSend("a", one);
    assert.deepEqual(second.beginSend("b", shared, now, checks), { kind: "begin" });
    second.completeSend("b", shared, "smtp-shared", now);
    assert.equal(first.submissionsSinceMailbox("a-one", now), 1);
    assert.equal(first.submissionsSinceMailbox("a-one", new Date(now.getTime() + 1)), 0);
  } finally {
    second.close(); first.close(); rmSync(directory, { recursive: true, force: true });
  }
});

function baseInput() {
  return {
    mailboxId: "a-one-SU5CT1g",
    to: ["alice@example.invalid"],
    cc: [] as string[],
    bcc: [] as string[],
    subject: "季度机密主题-加密抽查",
    text: "正文内容-不得明文落库-0xdeadbeef",
  };
}

test("draft store rejects keys that are not exactly 32 bytes", async () => {
  await assert.rejects(
    DraftStore.open(join(tmpdir(), "nx-inbox-draft-badkey", "d.sqlite"), Buffer.alloc(31)),
    DraftStoreUnavailableError,
  );
});

test("drafts survive reopening the same sqlite file and stay encrypted at rest", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-drafts-"));
  const path = join(directory, "accounts.sqlite");
  const now = new Date("2026-11-30T09:00:00.000Z");
  try {
    const first = await DraftStore.open(path, KEY);
    const created = first.createDraft({
      owner: "user-a",
      input: baseInput(),
      idempotencyKey: "op-1",
      now,
      dryRun: true,
    });
    first.close();

    const reopened = await DraftStore.open(path, KEY);
    const snapshot = reopened.getDraft("user-a", created.draftId, new Date(now.getTime() + 1000));
    assert.ok(snapshot);
    assert.equal(snapshot.id, created.draftId);
    assert.equal(snapshot.owner, "user-a");
    assert.deepEqual(snapshot.to, ["alice@example.invalid"]);
    assert.equal(snapshot.subject, "季度机密主题-加密抽查");
    assert.equal(snapshot.text, "正文内容-不得明文落库-0xdeadbeef");
    assert.equal(snapshot.status, "prepared");
    assert.equal(snapshot.dryRun, true);
    reopened.close();

    const raw = readFileSync(path);
    assert.equal(raw.includes(Buffer.from("季度机密主题-加密抽查", "utf8")), false);
    assert.equal(raw.includes(Buffer.from("0xdeadbeef", "utf8")), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("idempotency returns the same draft for identical content and conflicts on changed content", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-idem-"));
  const store = await DraftStore.open(join(directory, "accounts.sqlite"), KEY);
  const now = new Date("2026-11-30T09:00:00.000Z");
  try {
    const first = store.createDraft({
      owner: "user-a",
      input: baseInput(),
      idempotencyKey: "op-1",
      now,
      dryRun: true,
    });
    const replay = store.createDraft({
      owner: "user-a",
      input: baseInput(),
      idempotencyKey: "op-1",
      now: new Date(now.getTime() + 1000),
      dryRun: true,
    });
    assert.equal(replay.draftId, first.draftId);

    const rows = store.countRowsForOwner("user-a");
    assert.equal(rows, 1);

    assert.throws(
      () =>
        store.createDraft({
          owner: "user-a",
          input: { ...baseInput(), subject: "换了主题" },
          idempotencyKey: "op-1",
          now,
          dryRun: true,
        }),
      IdempotencyConflictError,
    );
    assert.equal(store.countRowsForOwner("user-a"), 1);
    const unchanged = store.getDraft("user-a", first.draftId, now);
    assert.equal(unchanged?.subject, "季度机密主题-加密抽查");

    const replayReordered = store.createDraft({
      owner: "user-a",
      input: { ...baseInput(), to: ["alice@example.invalid"].reverse() },
      idempotencyKey: "op-1",
      now: new Date(now.getTime() + 2000),
      dryRun: true,
    });
    assert.equal(replayReordered.draftId, first.draftId);

    const otherUser = store.createDraft({
      owner: "user-b",
      input: baseInput(),
      idempotencyKey: "op-1",
      now,
      dryRun: true,
    });
    assert.notEqual(otherUser.draftId, first.draftId);
    assert.equal(store.countRowsForOwner("user-b"), 1);

    const withoutKey = store.createDraft({
      owner: "user-a",
      input: baseInput(),
      idempotencyKey: "",
      now,
      dryRun: true,
    });
    assert.notEqual(withoutKey.draftId, first.draftId);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("expired drafts report expired status and lose their ciphertext after the grace window", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-expiry-"));
  const path = join(directory, "accounts.sqlite");
  const createdAt = new Date("2026-11-30T09:00:00.000Z");
  try {
    const store = await DraftStore.open(path, KEY);
    const created = store.createDraft({
      owner: "user-a",
      input: baseInput(),
      idempotencyKey: "",
      now: createdAt,
      dryRun: true,
    });
    const expiresAtMs = Date.parse(created.expiresAt);

    const justExpired = store.getDraft("user-a", created.draftId, new Date(expiresAtMs + 1000));
    assert.ok(justExpired);
    assert.equal(justExpired.status, "expired");
    assert.equal(justExpired.subject, "季度机密主题-加密抽查");

    const longExpired = store.getDraft(
      "user-a",
      created.draftId,
      new Date(expiresAtMs + 24 * 60 * 60 * 1000 + 1000),
    );
    assert.ok(longExpired);
    assert.equal(longExpired.status, "expired");
    assert.equal(longExpired.subject, "");
    assert.equal(longExpired.text, "");

    const raw = new Database(path)
      .prepare("SELECT subject_cipher, text_cipher FROM drafts WHERE id = ?")
      .get(created.draftId) as { subject_cipher: string | null; text_cipher: string | null };
    assert.equal(raw.subject_cipher, null);
    assert.equal(raw.text_cipher, null);
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("reject marks prepared drafts rejected and refuses non-prepared ones", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-reject-"));
  const store = await DraftStore.open(join(directory, "accounts.sqlite"), KEY);
  const now = new Date("2026-11-30T09:00:00.000Z");
  try {
    const draft = store.createDraft({
      owner: "user-a",
      input: baseInput(),
      idempotencyKey: "",
      now,
      dryRun: true,
    });
    const rejected = store.rejectDraft("user-a", draft.draftId, now) as DraftSnapshot;
    assert.equal(rejected.status, "rejected");

    const again = store.rejectDraft("user-a", draft.draftId, now) as DraftSnapshot;
    assert.equal(again.status, "rejected");

    const missing = store.rejectDraft("user-a", "draft_missing", now);
    assert.equal(missing, null);
    const foreign = store.rejectDraft("user-b", draft.draftId, now);
    assert.equal(foreign, null);

    const expired = store.createDraft({
      owner: "user-b",
      input: baseInput(),
      idempotencyKey: "",
      now,
      dryRun: true,
    });
    const later = new Date(Date.parse(expired.expiresAt) + 1000);
    assert.equal(store.rejectDraft("user-b", expired.draftId, later), "not-rejectable");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("audit metadata serialization drops forbidden fields", () => {
  const sanitized = sanitizeAuditMetadata({
    draftId: "draft_1",
    messageId: "m-1",
    mailboxId: "box-1",
    to: ["a@example.invalid"],
    outcome: "failed",
    reason: "stub_mailbox",
    text: "不该出现的正文",
    subject: "不该出现的主题",
    token: "不该出现的令牌",
    password: "不该出现的密码",
    authorization: "Bearer 不该出现的头",
  });
  assert.deepEqual(Object.keys(sanitized).sort(), [
    "draftId",
    "mailboxId",
    "messageId",
    "outcome",
    "reason",
    "to",
  ]);
});

test("beginSend admits exactly one real submission attempt per draft", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-send-"));
  const store = await DraftStore.open(join(directory, "accounts.sqlite"), KEY);
  const now = new Date("2026-11-30T09:00:00.000Z");
  try {
    const draft = store.createDraft({
      owner: "user-a",
      input: baseInput(),
      idempotencyKey: "",
      now,
      dryRun: false,
    });
    assert.deepEqual(store.beginSend("user-a", draft.draftId, now), { kind: "begin" });
    assert.deepEqual(store.beginSend("user-a", draft.draftId, now), { kind: "in-progress" });
    assert.equal(store.beginSend("user-a", "draft_missing", now), null);

    store.completeSend("user-a", draft.draftId, "smtp-abc-1", new Date(now.getTime() + 1000));
    assert.deepEqual(store.beginSend("user-a", draft.draftId, new Date(now.getTime() + 2000)), {
      kind: "already-sent",
      providerMessageId: "smtp-abc-1",
    });
    assert.equal(store.sentProviderMessageId("user-a", draft.draftId), "smtp-abc-1");
    assert.equal(store.sentProviderMessageId("user-b", draft.draftId), null);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("completeSend records the provider id and clears ciphertext; abortSend restores prepared", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-complete-"));
  const path = join(directory, "accounts.sqlite");
  const store = await DraftStore.open(path, KEY);
  const now = new Date("2026-11-30T09:00:00.000Z");
  try {
    const draft = store.createDraft({
      owner: "user-a",
      input: baseInput(),
      idempotencyKey: "",
      now,
      dryRun: false,
    });
    assert.deepEqual(store.beginSend("user-a", draft.draftId, now), { kind: "begin" });

    store.abortSend("user-a", draft.draftId);
    const restored = store.getDraft("user-a", draft.draftId, now);
    assert.equal(restored?.status, "prepared");
    assert.equal(restored?.text, "正文内容-不得明文落库-0xdeadbeef");

    store.beginSend("user-a", draft.draftId, now);
    store.completeSend("user-a", draft.draftId, "smtp-abc-2", now);
    const sent = store.getDraft("user-a", draft.draftId, now);
    assert.equal(sent?.status, "sent");
    assert.equal(sent?.subject, "");
    assert.equal(sent?.text, "");
    assert.deepEqual(sent?.to, ["alice@example.invalid"]);

    const raw = new Database(path)
      .prepare("SELECT subject_cipher, text_cipher, provider_message_id, sent_at FROM drafts WHERE id = ?")
      .get(draft.draftId) as {
      subject_cipher: string | null;
      text_cipher: string | null;
      provider_message_id: string | null;
      sent_at: string | null;
    };
    assert.equal(raw.subject_cipher, null);
    assert.equal(raw.text_cipher, null);
    assert.equal(raw.provider_message_id, "smtp-abc-2");
    assert.equal(raw.sent_at, now.toISOString());
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("submissionsSince counts only completed submissions inside the rolling window", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-quota-"));
  const store = await DraftStore.open(join(directory, "accounts.sqlite"), KEY);
  const now = new Date("2026-11-30T09:00:00.000Z");
  try {
    for (let index = 0; index < 2; index += 1) {
      const draft = store.createDraft({
        owner: "user-a",
        input: { ...baseInput(), subject: `第 ${index} 封` },
        idempotencyKey: "",
        now,
        dryRun: false,
      });
      store.beginSend("user-a", draft.draftId, now);
      store.completeSend("user-a", draft.draftId, `smtp-${index}`, now);
    }
    const prepared = store.createDraft({
      owner: "user-a",
      input: { ...baseInput(), subject: "未提交" },
      idempotencyKey: "",
      now,
      dryRun: false,
    });
    void prepared;
    assert.equal(store.submissionsSince("user-a", new Date(now.getTime() - 60 * 60 * 1000)), 2);
    assert.equal(store.submissionsSince("user-b", now), 0);
    assert.equal(store.submissionsSince("user-a", new Date(now.getTime() + 1000)), 0);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("draft list filters by owner, status and mailbox and never returns the body", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-draft-list-"));
  const store = await DraftStore.open(join(directory, "accounts.sqlite"), KEY);
  const now = new Date("2026-11-30T09:00:00.000Z");
  try {
    const web = store.createDraft({
      owner: "user-a",
      input: baseInput(),
      idempotencyKey: "list-web",
      now,
      dryRun: true,
      source: "web",
    });
    const mcp = store.createDraft({
      owner: "user-a",
      input: { ...baseInput(), mailboxId: "other-box", subject: "MCP 主题" },
      idempotencyKey: "list-mcp",
      now: new Date(now.getTime() + 1000),
      dryRun: false,
      source: "mcp",
    });
    store.createDraft({
      owner: "user-b",
      input: baseInput(),
      idempotencyKey: "list-b",
      now,
      dryRun: true,
      source: "web",
    });
    const rejected = store.createDraft({
      owner: "user-a",
      input: { ...baseInput(), subject: "将废弃" },
      idempotencyKey: "list-reject",
      now,
      dryRun: true,
    });
    store.rejectDraft("user-a", rejected.draftId, now);

    const listed = store.listDrafts("user-a", now);
    assert.equal(listed[0]?.id, mcp.draftId);
    assert.deepEqual(
      listed.slice(1).map((item) => item.id).sort(),
      [rejected.draftId, web.draftId].sort(),
    );
    const webRow = listed.find((item) => item.id === web.draftId);
    assert.ok(webRow);
    assert.equal(webRow.source, "web");
    assert.equal(webRow.subject, baseInput().subject);
    assert.equal("text" in webRow, false);
    assert.equal(JSON.stringify(listed).includes(baseInput().text), false);
    assert.equal(listed.find((item) => item.id === mcp.draftId)?.source, "mcp");
    assert.deepEqual(
      store.listDrafts("user-a", now, { mailboxId: "other-box" }).map((item) => item.id),
      [mcp.draftId],
    );
    assert.deepEqual(
      store.listDrafts("user-a", now, { status: "rejected" }).map((item) => item.id),
      [rejected.draftId],
    );
    assert.equal(
      store.listDrafts("user-a", now, { status: "prepared" }).some((item) => item.id === rejected.draftId),
      false,
    );
    const expiredAt = new Date(Date.parse(store.getDraft("user-a", web.draftId, now)!.expiresAt) + 1000);
    assert.deepEqual(
      store.listDrafts("user-a", expiredAt, { status: "expired" }).map((item) => item.id).sort(),
      [mcp.draftId, web.draftId].sort(),
    );
    assert.equal(store.listDrafts("user-b", now).length, 1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("exact duplicate looks at sent content hash inside the supplied window only", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-duplicate-"));
  const store = await DraftStore.open(join(directory, "accounts.sqlite"), KEY);
  const now = new Date("2026-11-30T09:00:00.000Z");
  const input = { ...baseInput(), subject: "同一封", text: "完全相同的正文" };
  try {
    const sent = store.createDraft({
      owner: "user-a",
      input,
      idempotencyKey: "dup-sent",
      now,
      dryRun: false,
    });
    const pending = store.createDraft({
      owner: "user-a",
      input,
      idempotencyKey: "dup-pending",
      now,
      dryRun: false,
    });
    const other = store.createDraft({
      owner: "user-a",
      input: { ...input, subject: "另一封" },
      idempotencyKey: "dup-other",
      now,
      dryRun: false,
    });
    const foreign = store.createDraft({
      owner: "user-b",
      input,
      idempotencyKey: "dup-foreign",
      now,
      dryRun: false,
    });
    assert.equal(store.hasRecentExactDuplicate("user-a", pending.draftId, new Date(now.getTime() - 10 * 60 * 1000)), false);
    store.beginSend("user-a", sent.draftId, now);
    store.completeSend("user-a", sent.draftId, "smtp-dup", now);
    const windowStart = new Date(now.getTime() - 10 * 60 * 1000);
    assert.equal(store.hasRecentExactDuplicate("user-a", pending.draftId, windowStart), true);
    assert.equal(store.hasRecentExactDuplicate("user-a", other.draftId, windowStart), false);
    assert.equal(store.hasRecentExactDuplicate("user-b", foreign.draftId, windowStart), false);
    assert.equal(store.hasRecentExactDuplicate("user-a", sent.draftId, windowStart), false);
    const later = new Date(now.getTime() + 11 * 60 * 1000);
    assert.equal(
      store.hasRecentExactDuplicate("user-a", pending.draftId, new Date(later.getTime() - 10 * 60 * 1000)),
      false,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
