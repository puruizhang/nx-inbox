import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DraftStore } from "./draft-store.js";
import {
  parseHourlyLimit,
  SendGuard,
  type BeginSendOutcome,
  type SendGuardInput,
} from "./send-guard.js";
import type { OutgoingMail, SendTarget } from "./providers.js";

type StoreCalls = {
  begin: Array<[string, string]>;
  complete: Array<[string, string, string]>;
  abort: Array<[string, string]>;
  unknown: Array<[string, string]>;
  sentId: Array<[string, string]>;
  submissions: Array<[string, string]>;
  mailboxSubmissions: Array<[string, string]>;
  duplicates: Array<[string, string, string]>;
};

type FakeStoreOptions = {
  beginResults: BeginSendOutcome[];
  sentId?: string | null;
  submissions?: number;
  mailboxSubmissions?: number;
  duplicate?: boolean;
};

function snapshot(): SendGuardInput["draft"] {
  return {
    id: "draft_1",
    owner: "user-a",
    mailboxId: "box-1",
    to: ["dest@example.test"],
    cc: [],
    bcc: [],
    subject: "确认后的主题",
    text: "确认后的正文",
    createdAt: "2026-11-30T09:00:00.000Z",
    expiresAt: "2026-11-30T09:30:00.000Z",
    dryRun: false,
    status: "prepared",
  };
}

const configuredTarget: SendTarget = {
  kind: "ready",
  from: "sender@example.test",
  transport: "smtp",
};

for (const scenario of ["hourly", "duplicate", "shared"] as const) {
  test(`concurrent ${scenario} submissions reserve capacity before transport completes`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "nx-send-race-"));
    const path = join(directory, "drafts.sqlite");
    const store = await DraftStore.open(path, Buffer.alloc(32, 7));
    const peer = await DraftStore.open(path, Buffer.alloc(32, 7));
    const now = new Date("2026-11-30T09:10:00Z");
    const audits: Array<{ action: string; metadata: Record<string, unknown> }> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const sends: OutgoingMail[] = [];
    const transport = async (mail: OutgoingMail) => {
      sends.push(mail);
      await gate;
      return { providerMessageId: "reserved-1" };
    };
    try {
      const inputs = Array.from({ length: scenario === "hourly" ? 3 : 2 }, (_, index) => {
        const owner = scenario === "shared" ? `member-${index}` : "user-a";
        const created = store.createDraft({
          owner,
          input: { ...snapshot(), mailboxId: scenario === "shared" ? `shared-box-folder-${index}` : "box-1", subject: scenario === "duplicate" ? "Identical" : `Unique ${index}` },
          idempotencyKey: "", now, dryRun: false,
        });
        const draft = store.getDraft(owner, created.draftId, now)!;
        return baseInput({ owner, draft, transport, ...(scenario === "shared" ? { mailboxQuota: { hourlyLimit: 1, key: "shared-box" } } : {}) });
      });
      const guards = [store, peer].map((db) => new SendGuard({
        now: () => now, dryRun: () => false, hourlyLimit: () => scenario === "duplicate" ? 20 : 1,
        store: db, audit: (_actor, action, metadata) => audits.push({ action, metadata }),
      }));
      const pending = inputs.map((input, index) => guards[index % guards.length].submit(input));
      assert.equal(sends.length, 1);
      assert.equal(store.submissionsSinceMailbox(scenario === "shared" ? "shared-box" : "box-1", now), 1);
      release();
      const outcomes = await Promise.all(pending);
      assert.equal(outcomes.filter((outcome) => outcome.kind === "sent").length, 1);
      const blocked = outcomes.filter((outcome) => outcome.kind === "rejected");
      assert.equal(blocked.length, inputs.length - 1);
      assert.ok(blocked.every((outcome) => outcome.code === (scenario === "duplicate" ? "duplicate" : "quota_exceeded")));
      assert.equal(audits.filter((entry) => entry.action === "send_rejected").length, inputs.length - 1);
    } finally {
      release();
      peer.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("atomic send rejections are reported and audited even after preflight passes", async () => {
  for (const kind of ["duplicate", "quota-exceeded"] as const) {
    const sends: OutgoingMail[] = [];
    const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
    const { guard } = buildGuard({ store: { beginResults: [{ kind }] }, sends, audits });
    const outcome = await guard.submit(baseInput({}, sends));
    assert.equal(outcome.kind, "rejected");
    assert.equal(outcome.kind === "rejected" && outcome.code, kind === "duplicate" ? "duplicate" : "quota_exceeded");
    assert.equal(sends.length, 0);
    assert.equal(audits[0].action, "send_rejected");
  }
});

function recordingTransport(sends: OutgoingMail[], result?: string) {
  return async (mail: OutgoingMail) => {
    sends.push(mail);
    return { providerMessageId: result ?? "smtp-1" };
  };
}

function buildGuard(options: {
  now?: () => Date;
  dryRun?: boolean;
  hourlyLimit?: number;
  store: FakeStoreOptions;
  sends: OutgoingMail[];
  audits?: Array<{ action: string; actor: string; metadata: Record<string, unknown> }>;
}) {
  const calls: StoreCalls = {
    begin: [],
    complete: [],
    abort: [],
    unknown: [],
    sentId: [],
    submissions: [],
    mailboxSubmissions: [],
    duplicates: [],
  };
  let beginIndex = 0;
  const guard = new SendGuard({
    now: options.now ?? (() => new Date("2026-11-30T09:10:00.000Z")),
    dryRun: () => options.dryRun ?? false,
    hourlyLimit: () => options.hourlyLimit ?? 20,
    store: {
      beginSend(owner, draftId, _now, checks) {
        calls.begin.push([owner, draftId]);
        if (checks.mailboxKey === undefined) calls.submissions.push([owner, checks.quotaSince.toISOString()]);
        else calls.mailboxSubmissions.push([checks.mailboxKey, checks.quotaSince.toISOString()]);
        const used = checks.mailboxKey === undefined ? options.store.submissions ?? 0 : options.store.mailboxSubmissions ?? 0;
        if (used >= checks.hourlyLimit) return { kind: "quota-exceeded" };
        const outcome =
          options.store.beginResults[beginIndex] ??
          options.store.beginResults[options.store.beginResults.length - 1] ??
          null;
        beginIndex += 1;
        return outcome;
      },
      completeSend(owner, draftId, providerMessageId) {
        calls.complete.push([owner, draftId, providerMessageId]);
      },
      abortSend(owner, draftId) {
        calls.abort.push([owner, draftId]);
      },
      markSendUnknown(owner, draftId) {
        calls.unknown.push([owner, draftId]);
      },
      sentProviderMessageId(owner, draftId) {
        calls.sentId.push([owner, draftId]);
        return options.store.sentId ?? null;
      },
      submissionsSince(owner, since) {
        calls.submissions.push([owner, since.toISOString()]);
        return options.store.submissions ?? 0;
      },
      submissionsSinceMailbox(mailboxKey, since) {
        calls.mailboxSubmissions.push([mailboxKey, since.toISOString()]);
        return options.store.mailboxSubmissions ?? 0;
      },
      hasRecentExactDuplicate(owner, draftId, since) {
        calls.duplicates.push([owner, draftId, since.toISOString()]);
        return options.store.duplicate ?? false;
      },
    },
    audit: (actor, action, metadata) => {
      options.audits?.push({ action, actor, metadata });
    },
  });
  return { guard, calls };
}

function baseInput(
  overrides: Partial<SendGuardInput> = {},
  sends?: OutgoingMail[],
): SendGuardInput {
  return {
    owner: "user-a",
    draft: snapshot(),
    snapshotFrom: "sender@example.test",
    target: configuredTarget,
    transport: recordingTransport(sends ?? []),
    ...overrides,
  };
}

test("dry-run audits and never touches the transport, quota or draft state", async () => {
  const sends: OutgoingMail[] = [];
  const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
  const { guard, calls } = buildGuard({
    dryRun: true,
    store: { beginResults: [] },
    sends,
    audits,
  });
  const outcome = await guard.submit(baseInput());
  assert.deepEqual(outcome, { kind: "dry-run" });
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
  assert.equal(calls.submissions.length, 0);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, "send_dry_run");
  assert.deepEqual(Object.keys(audits[0].metadata).sort(), [
    "draftId",
    "mailboxId",
    "to",
  ]);
});

test("a confirmed draft is submitted exactly once and marked sent", async () => {
  const sends: OutgoingMail[] = [];
  const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [{ kind: "begin" }] },
    sends,
    audits,
  });
  const outcome = await guard.submit(baseInput({}, sends));
  assert.deepEqual(outcome, { kind: "sent", providerMessageId: "smtp-1" });
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0], {
    from: "sender@example.test",
    to: ["dest@example.test"],
    cc: [],
    bcc: [],
    subject: "确认后的主题",
    text: "确认后的正文",
  });
  assert.deepEqual(calls.begin, [["user-a", "draft_1"]]);
  assert.deepEqual(calls.complete, [["user-a", "draft_1", "smtp-1"]]);
  assert.equal(calls.abort.length, 0);
  const submitted = audits.filter((row) => row.action === "send_submitted");
  assert.equal(submitted.length, 1);
});

test("repeat confirmation of a sent draft returns the original provider message id", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [], sentId: "smtp-1" },
    sends,
  });
  const draft = { ...snapshot(), status: "sent" as const };
  const outcome = await guard.submit(baseInput({ draft }));
  assert.deepEqual(outcome, { kind: "already-sent", providerMessageId: "smtp-1" });
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
});

test("a second confirmation racing the first hits send_in_progress and the transport stays at one call", async () => {
  const sends: OutgoingMail[] = [];
  const { guard } = buildGuard({
    store: {
      beginResults: [{ kind: "begin" }, { kind: "in-progress" }],
    },
    sends,
  });
  const first = guard.submit(baseInput({}, sends));
  const second = guard.submit(baseInput({}, sends));
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  assert.deepEqual(firstOutcome, { kind: "sent", providerMessageId: "smtp-1" });
  assert.deepEqual(secondOutcome, { kind: "in-progress" });
  assert.equal(sends.length, 1);
});

test("a draft stuck in sending returns send_in_progress without calling the transport", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [] },
    sends,
  });
  const draft = { ...snapshot(), status: "sending" as const };
  const outcome = await guard.submit(baseInput({ draft }));
  assert.deepEqual(outcome, { kind: "in-progress" });
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
});

test("a definite pre-submit transport failure restores prepared state and reports send_failed", async () => {
  const { guard, calls } = buildGuard({
    store: { beginResults: [{ kind: "begin" }] },
    sends: [],
  });
  const outcome = await guard.submit(
    baseInput({
      transport: async () => {
        throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      },
    }),
  );
  assert.deepEqual(outcome, {
    kind: "rejected",
    code: "send_failed",
    message: "SMTP 提交失败，草稿已恢复待确认状态，可以重新确认",
  });
  assert.deepEqual(calls.abort, [["user-a", "draft_1"]]);
});

test("an ambiguous transport failure locks the draft as send_unknown instead of rolling back", async () => {
  const { guard, calls } = buildGuard({
    store: { beginResults: [{ kind: "begin" }] },
    sends: [],
  });
  const outcome = await guard.submit(
    baseInput({
      transport: async () => {
        throw Object.assign(new Error("socket timed out after DATA"), { code: "ETIMEDOUT" });
      },
    }),
  );
  assert.equal(outcome.kind, "send-unknown");
  assert.deepEqual(calls.abort, []);
  assert.deepEqual(calls.unknown, [["user-a", "draft_1"]]);

  for (const ambiguousError of [
    Object.assign(new Error("Connection closed unexpectedly"), { code: "ECONNECTION", command: "CONN" }),
    Object.assign(new Error("socket reset"), { code: "ESOCKET", originalCode: "ECONNRESET", command: "CONN" }),
    Object.assign(new Error("socket timeout"), { code: "ETIMEDOUT", command: "CONN" }),
  ]) {
    const { guard: g, calls: c } = buildGuard({ store: { beginResults: [{ kind: "begin" }] }, sends: [] });
    const res = await g.submit(baseInput({ transport: async () => { throw ambiguousError; } }));
    assert.equal(res.kind, "send-unknown");
    assert.deepEqual(c.abort, []);
    assert.deepEqual(c.unknown, [["user-a", "draft_1"]]);
  }

  const { guard: refusedGuard, calls: refusedCalls } = buildGuard({
    store: { beginResults: [{ kind: "begin" }] },
    sends: [],
  });
  const refusedOutcome = await refusedGuard.submit(
    baseInput({
      transport: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ESOCKET",
          originalCode: "ECONNREFUSED",
          command: "CONN",
        });
      },
    }),
  );
  assert.equal(refusedOutcome.kind, "rejected");
  assert.deepEqual(refusedCalls.abort, [["user-a", "draft_1"]]);
  assert.deepEqual(refusedCalls.unknown, []);
});

test("a draft in send_unknown returns send-unknown without calling the transport", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [] },
    sends,
  });
  const draft = { ...snapshot(), status: "send_unknown" as const };
  const outcome = await guard.submit(baseInput({ draft }));
  assert.deepEqual(outcome, { kind: "send-unknown" });
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
});

test("stub mailboxes are rejected before the transport runs", async () => {
  const sends: OutgoingMail[] = [];
  const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [] },
    sends,
    audits,
  });
  const outcome = await guard.submit(
    baseInput({ target: { kind: "stub" } }),
  );
  assert.deepEqual(outcome, {
    kind: "rejected",
    code: "stub_mailbox",
    message: "示例邮箱不能发送",
  });
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
  assert.equal(
    audits.some(
      (row) =>
        row.action === "send_rejected" &&
        row.metadata.reason === "stub_mailbox",
    ),
    true,
  );
});

test("a connection without SMTP host is rejected as smtp_not_configured", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [] },
    sends,
  });
  const outcome = await guard.submit(
    baseInput({
      target: { kind: "unconfigured", from: "sender@example.test" },
      transport: null,
    }),
  );
  assert.deepEqual(outcome, {
    kind: "rejected",
    code: "smtp_not_configured",
    message: "该邮箱连接未保存 SMTP 主机，无法真实发送",
  });
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
});

test("an .invalid address is rejected as from_mismatch with zero transport calls", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [] },
    sends,
  });
  const outcome = await guard.submit(
    baseInput({
      target: {
        kind: "ready",
        from: "sender@example.invalid",
        transport: "smtp",
      },
      snapshotFrom: "sender@example.invalid",
    }),
  );
  assert.deepEqual(outcome, {
    kind: "rejected",
    code: "from_mismatch",
    message: "发件人与该邮箱连接已授权的身份不一致",
  });
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
});

test("a sender that differs from the connection identity is rejected regardless of case", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [{ kind: "begin" }] },
    sends,
  });
  const outcome = await guard.submit(
    baseInput({
      target: { kind: "ready", from: "sender@example.test", transport: "smtp" },
      snapshotFrom: "someone-else@example.test",
    }, sends),
  );
  assert.deepEqual(outcome.kind, "rejected");
  assert.equal((outcome as { code: string }).code, "from_mismatch");
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);

  const ok = await guard.submit(
    baseInput({
      snapshotFrom: "  Sender@Example.Test  ",
    }, sends),
  );
  assert.equal(ok.kind, "sent");
  assert.equal(sends.length, 1);
});

test("an unknown mailbox target is rejected without the transport", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [] },
    sends,
  });
  const outcome = await guard.submit(baseInput({ target: null, transport: null }));
  assert.deepEqual(outcome.kind, "rejected");
  assert.equal((outcome as { code: string }).code, "unknown_mailbox");
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
});

test("hourly quota rejects the third submission within the rolling window", async () => {
  const sends: OutgoingMail[] = [];
  const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
  const { guard, calls } = buildGuard({
    hourlyLimit: 2,
    store: {
      beginResults: [{ kind: "begin" }],
      submissions: 2,
    },
    sends,
    audits,
  });
  const outcome = await guard.submit(baseInput({}, sends));
  assert.deepEqual(outcome, {
    kind: "rejected",
    code: "quota_exceeded",
    message: "发送配额已用尽，请稍后再试",
  });
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 1);
  assert.equal(calls.submissions.length, 1);
  const since = new Date(calls.submissions[0][1]);
  const now = new Date("2026-11-30T09:10:00.000Z");
  assert.equal(now.getTime() - since.getTime(), 60 * 60 * 1000);
  assert.equal(
    audits.some(
      (row) =>
        row.action === "send_rejected" && row.metadata.reason === "quota",
    ),
    true,
  );
});

test("a limit of zero rejects every real submission", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    hourlyLimit: 0,
    store: { beginResults: [{ kind: "begin" }], submissions: 0 },
    sends,
  });
  const outcome = await guard.submit(baseInput());
  assert.equal((outcome as { code?: string }).code, "quota_exceeded");
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 1);
});

test("submissions older than the rolling window no longer count against the quota", async () => {
  const submissions: Array<[string, string]> = [];
  const calls: StoreCalls = {
    begin: [],
    complete: [],
    abort: [],
    unknown: [],
    sentId: [],
    submissions,
    mailboxSubmissions: [],
    duplicates: [],
  };
  let clock = new Date("2026-11-30T09:10:00.000Z");
  let counted = 2;
  const guard = new SendGuard({
    now: () => clock,
    dryRun: () => false,
    hourlyLimit: () => 2,
    store: {
      beginSend: (_owner, _id, _now, checks) => {
        submissions.push(["user-a", checks.quotaSince.toISOString()]);
        return clock.getTime() >= new Date("2026-11-30T10:10:00.000Z").getTime()
          ? { kind: "begin" }
          : { kind: "quota-exceeded" };
      },
      completeSend: () => undefined,
      abortSend: () => undefined,
      markSendUnknown: () => undefined,
      sentProviderMessageId: () => "smtp-1",
      submissionsSince: (_owner, since) => {
        submissions.push(["user-a", since.toISOString()]);
        return clock.getTime() >= new Date("2026-11-30T10:10:00.000Z").getTime()
          ? counted - 1
          : counted;
      },
      hasRecentExactDuplicate: () => false,
    },
    audit: () => undefined,
  });

  const blocked = await guard.submit(baseInput());
  assert.equal((blocked as { code?: string }).code, "quota_exceeded");
  clock = new Date("2026-11-30T10:10:00.000Z");
  const allowed = await guard.submit(baseInput());
  assert.deepEqual(allowed, { kind: "sent", providerMessageId: "smtp-1" });
  assert.equal(submissions.length, 2);
  void calls;
});

test("rejected and expired drafts are refused before any check", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [] },
    sends,
  });
  const rejected = await guard.submit(
    baseInput({ draft: { ...snapshot(), status: "rejected" } }),
  );
  assert.equal((rejected as { code?: string }).code, "draft_not_sendable");
  const expired = await guard.submit(
    baseInput({ draft: { ...snapshot(), status: "expired" } }),
  );
  assert.equal((expired as { code?: string }).code, "draft_not_sendable");
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
});

test("a graph-style transport goes through the same single-submission guard", async () => {
  const sendRequests: OutgoingMail[] = [];
  const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
  const graphTransport = async (mail: OutgoingMail) => {
    sendRequests.push(mail);
    return { providerMessageId: `graph-sent-${sendRequests.length}` };
  };
  const { guard, calls } = buildGuard({
    store: { beginResults: [{ kind: "begin" }] },
    sends: [],
    audits,
  });
  const first = await guard.submit(baseInput({ transport: graphTransport }, sendRequests));
  assert.deepEqual(first, { kind: "sent", providerMessageId: "graph-sent-1" });
  assert.equal(sendRequests.length, 1);
  assert.equal(calls.complete.length, 1);

  const repeatGuard = buildGuard({
    store: { beginResults: [], sentId: "graph-sent-1" },
    sends: [],
    audits,
  }).guard;
  const draft = { ...snapshot(), status: "sent" as const };
  const repeat = await repeatGuard.submit(baseInput({ draft, transport: graphTransport }, sendRequests));
  assert.deepEqual(repeat, { kind: "already-sent", providerMessageId: "graph-sent-1" });
  assert.equal(sendRequests.length, 1);

  const concurrent = buildGuard({
    store: { beginResults: [{ kind: "begin" }, { kind: "in-progress" }] },
    sends: [],
    audits,
  }).guard;
  const [a, b] = await Promise.all([
    concurrent.submit(baseInput({ transport: graphTransport }, sendRequests)),
    concurrent.submit(baseInput({ transport: graphTransport }, sendRequests)),
  ]);
  assert.equal(sendRequests.length, 2);
  const kinds = [a.kind, b.kind].sort();
  assert.deepEqual(kinds, ["in-progress", "sent"]);
});

test("content rules reject before dry-run, quota and submit, and audit only the reason code", async () => {
  const sends: OutgoingMail[] = [];
  const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
  const { guard, calls } = buildGuard({
    dryRun: true,
    hourlyLimit: 0,
    store: { beginResults: [{ kind: "begin" }], submissions: 99, duplicate: true },
    sends,
    audits,
  });
  const empty = await guard.submit(
    baseInput({ draft: { ...snapshot(), text: " \n" } }, sends),
  );
  assert.equal(empty.kind, "rejected");
  assert.equal((empty as { code: string }).code, "empty_body");

  const placeholder = await guard.submit(
    baseInput({ draft: { ...snapshot(), id: "draft_2", text: "你好 {name}" } }, sends),
  );
  assert.equal((placeholder as { code: string }).code, "leftover_placeholder");
  assert.equal(JSON.stringify(audits).includes("{name}"), false);
  assert.equal(JSON.stringify(audits).includes("你好"), false);

  const duplicate = await guard.submit(baseInput({ draft: { ...snapshot(), id: "draft_3" } }, sends));
  assert.equal((duplicate as { code: string }).code, "duplicate");
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
  assert.equal(calls.submissions.length, 0);
  assert.equal(calls.duplicates.length, 1);
  const since = new Date(calls.duplicates[0][2]);
  const now = new Date("2026-11-30T09:10:00.000Z");
  assert.equal(now.getTime() - since.getTime(), 10 * 60 * 1000);
  assert.deepEqual(
    audits.map((row) => row.metadata.reason),
    ["empty_body", "leftover_placeholder", "duplicate"],
  );
  for (const row of audits) {
    assert.equal(row.action, "send_rejected");
    assert.equal("subject" in row.metadata, false);
    assert.equal("text" in row.metadata, false);
  }
});

test("claiming an attachment without one is rejected before quota and submit", async () => {
  const sends: OutgoingMail[] = [];
  const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
  const { guard, calls } = buildGuard({
    store: { beginResults: [{ kind: "begin" }] },
    sends,
    audits,
  });
  const outcome = await guard.submit(
    baseInput(
      { draft: { ...snapshot(), text: "请看附件，文件随后补上。" } },
      sends,
    ),
  );
  assert.equal(outcome.kind, "rejected");
  assert.equal((outcome as { code: string }).code, "claimed_attachment");
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
  assert.equal(calls.submissions.length, 0);
  assert.equal(audits[0]?.metadata.reason, "claimed_attachment");
  assert.equal(JSON.stringify(audits).includes("请看附件"), false);

  const withFile = await guard.submit(
    baseInput(
      {
        draft: {
          ...snapshot(),
          id: "draft_file",
          text: "请看附件。",
          attachments: [
            {
              name: "note.txt",
              contentType: "text/plain",
              contentBase64: Buffer.from("hello").toString("base64"),
            },
          ],
        },
      },
      sends,
    ),
  );
  assert.equal(withFile.kind, "sent");
  assert.equal(sends[0]?.attachments?.[0]?.filename, "note.txt");
  assert.equal(sends[0]?.attachments?.[0]?.content.toString("utf8"), "hello");
});

test("an allowlist rejects outsiders before dry-run, quota and submit", async () => {
  const sends: OutgoingMail[] = [];
  const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
  const { guard, calls } = buildGuard({
    dryRun: true,
    hourlyLimit: 0,
    store: { beginResults: [{ kind: "begin" }], submissions: 99 },
    sends,
    audits,
  });
  const blocked = await guard.submit(
    baseInput({ allowlist: { enabled: true, addresses: ["other@example.test"] } }, sends),
  );
  assert.equal(blocked.kind, "rejected");
  assert.equal((blocked as { code: string }).code, "recipient_not_allowlisted");
  const emptyList = await guard.submit(
    baseInput({ allowlist: { enabled: true, addresses: [] } }, sends),
  );
  assert.equal((emptyList as { code: string }).code, "recipient_not_allowlisted");
  const ccBlocked = await guard.submit(
    baseInput({
      allowlist: { enabled: true, addresses: ["dest@example.test"] },
      draft: { ...snapshot(), cc: ["hidden@example.test"] },
    }, sends),
  );
  assert.equal((ccBlocked as { code: string }).code, "recipient_not_allowlisted");
  const allowed = await guard.submit(
    baseInput({ allowlist: { enabled: true, addresses: ["Dest@example.test"] } }, sends),
  );
  assert.equal(allowed.kind, "dry-run");
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
  assert.equal(calls.submissions.length, 0);
  assert.equal(JSON.stringify(audits).includes("other@example.test"), false);
});

test("one-shot dry-run does not submit when the global switch is off", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    dryRun: false,
    store: { beginResults: [{ kind: "begin" }] },
    sends,
  });
  const outcome = await guard.submit(baseInput({ forceDryRun: true }, sends));
  assert.deepEqual(outcome, { kind: "dry-run" });
  assert.equal(sends.length, 0);
  assert.equal(calls.begin.length, 0);
  assert.equal(calls.submissions.length, 0);
});

test("a connection quota replaces the global hourly cap and counts that connection", async () => {
  const sends: OutgoingMail[] = [];
  const { guard, calls } = buildGuard({
    hourlyLimit: 20,
    store: { beginResults: [{ kind: "begin" }], submissions: 0, mailboxSubmissions: 1 },
    sends,
  });
  const blocked = await guard.submit(
    baseInput({ mailboxQuota: { hourlyLimit: 1, key: "box-conn" } }, sends),
  );
  assert.equal((blocked as { code: string }).code, "quota_exceeded");
  assert.equal(calls.submissions.length, 0);
  assert.deepEqual(calls.mailboxSubmissions.map((call) => call[0]), ["box-conn"]);
  assert.equal(sends.length, 0);
  const open = await guard.submit(
    baseInput({ mailboxQuota: { hourlyLimit: 2, key: "box-conn" } }, sends),
  );
  assert.equal(open.kind, "sent");
});

test("reviewOnTopic unavailable fails closed by default and allows only with reviewFailOpen", async () => {
  const sends: OutgoingMail[] = [];
  const audits: Array<{ action: string; actor: string; metadata: Record<string, unknown> }> = [];
  const { guard } = buildGuard({
    store: { beginResults: [{ kind: "begin" }] },
    sends,
    audits,
  });
  const blocked = await guard.submit(
    baseInput(
      {
        reviewOnTopic: async () => "unavailable",
      },
      sends,
    ),
  );
  assert.deepEqual(blocked, {
    kind: "rejected",
    code: "llm_review_unavailable",
    message: "出站审校服务当前不可用，已暂停提交，请稍后重试",
  });
  assert.equal(sends.length, 0);
  assert.equal(
    audits.some((row) => row.action === "send_rejected" && row.metadata.reason === "llm_review_unavailable"),
    true,
  );

  const allowed = await guard.submit(
    baseInput(
      {
        reviewOnTopic: async () => "unavailable",
        reviewFailOpen: true,
      },
      sends,
    ),
  );
  assert.deepEqual(allowed, { kind: "sent", providerMessageId: "smtp-1" });
  assert.equal(sends.length, 1);
});

test("hourly limit parsing defaults to 20 and refuses invalid values", () => {
  assert.equal(parseHourlyLimit(undefined), 20);
  assert.equal(parseHourlyLimit(""), 20);
  assert.equal(parseHourlyLimit("20"), 20);
  assert.equal(parseHourlyLimit("0"), 0);
  assert.equal(parseHourlyLimit(" 7 "), 7);
  assert.throws(() => parseHourlyLimit("-1"));
  assert.throws(() => parseHourlyLimit("1.5"));
  assert.throws(() => parseHourlyLimit("abc"));
});
