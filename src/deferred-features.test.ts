import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { buildCalendarReply, calendarInviteFromIcs } from "./calendar.js";
import { reviewOutboundDraft } from "./llm-review.js";
import { signWebhook } from "./webhook.js";
import { ProviderRegistry, type Message, type MessageSummary, type OutgoingMail, type Provider } from "./providers.js";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-deferred-"));
process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
process.env.NX_INBOX_AUDIT_PATH = join(directory, "audit.sqlite");
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_CREDENTIALS_KEY = "0".repeat(64);
process.env.NX_INBOX_API_TOKEN = "reader-secret-token";
process.env.NX_INBOX_SEND_TOKEN = "send-secret-token";
delete process.env.NX_INBOX_SEND_DRY_RUN;
delete process.env.WEBHOOK_URL;
delete process.env.WEBHOOK_SECRET;
delete process.env.NX_INBOX_LLM_REVIEW;
delete process.env.NX_INBOX_LLM_BASE_URL;
delete process.env.NX_INBOX_LLM_API_KEY;
delete process.env.NX_INBOX_LLM_MODEL;
delete process.env.CLAMAV_HOST;

const { createApp } = await import("./server.js");

const readerAuth = { authorization: "Bearer reader-secret-token" };
const sendAuth = { authorization: "Bearer send-secret-token" };
const sentMail: OutgoingMail[] = [];
let failTransport = false;
let clock = Date.parse("2026-12-02T00:00:00Z");

const summaries: MessageSummary[] = [
  { id: "m1", mailboxId: "box-1", subject: "未读一", from: "a@example.test", receivedAt: "2026-12-01T00:00:00Z", labels: ["INBOX"], unread: true },
  { id: "m2", mailboxId: "box-1", subject: "未读二", from: "b@example.test", receivedAt: "2026-12-01T00:00:00Z", labels: ["INBOX"], unread: true },
  { id: "m3", mailboxId: "box-1", subject: "已读", from: "c@example.test", receivedAt: "2026-12-01T00:00:00Z", labels: ["INBOX"], unread: false },
];

const invite = calendarInviteFromIcs([
  "BEGIN:VCALENDAR",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:uid-1",
  "SUMMARY:计划会",
  "DTSTART:20261202T010000Z",
  "DTEND:20261202T020000Z",
  "ORGANIZER:mailto:org@example.test",
  "ATTENDEE:mailto:owner@example.test",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n"));

const message: Message = {
  id: "msg-1",
  mailboxId: "box-1",
  subject: "邀请：计划会",
  from: "org@example.test",
  to: ["owner@example.test"],
  receivedAt: "2026-12-01T00:00:00Z",
  labels: ["INBOX"],
  text: "请参加计划会",
  calendar: invite ?? undefined,
};

const provider: Provider = {
  kind: "imap",
  async listMailboxes() {
    return [{ id: "box-1", displayName: "Inbox", address: "owner@example.test", provider: "imap", status: "connected" }];
  },
  async search() {
    return summaries;
  },
  async read(id) {
    return id === "msg-1" ? message : null;
  },
  async organize() {},
  matchesMailbox(id) {
    return id === "box-1";
  },
  sendTarget() {
    return { kind: "ready", from: "owner@example.test", transport: "smtp" };
  },
  sendTransport() {
    return async (mail) => {
      if (failTransport) throw Object.assign(new Error("smtp down"), { code: "ECONNREFUSED" });
      sentMail.push(mail);
      return { providerMessageId: `smtp-${sentMail.length}` };
    };
  },
};

const registry = new ProviderRegistry([], false, false, [provider]);
const webhookHits: Array<{ body: string; signature: string; timestamp: string }> = [];
const llmHits: string[] = [];
let llmOnTopic = true;

function readIncoming(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

const hooks = createServer(async (req, res) => {
  const raw = await readIncoming(req);
  if (req.url === "/hook") {
    webhookHits.push({
      body: raw,
      signature: String(req.headers["x-nx-inbox-signature"] ?? ""),
      timestamp: String(req.headers["x-nx-inbox-timestamp"] ?? ""),
    });
    res.writeHead(204).end();
    return;
  }
  llmHits.push(raw);
  const content = llmOnTopic ? '{"onTopic":true}' : '{"onTopic":false}';
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { content } }] }));
});
await new Promise<void>((resolve) => hooks.listen(0, "127.0.0.1", resolve));
const hookPort = (hooks.address() as { port: number }).port;

async function startApp(): Promise<HttpServer> {
  const app = await createApp({
    providers: registry,
    now: () => new Date(clock),
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  return app;
}

async function call(app: HttpServer, input: { method?: string; path: string; headers?: Record<string, string>; body?: unknown }): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`http://127.0.0.1:${(app.address() as { port: number }).port}${input.path}`, {
    method: input.method ?? "GET",
    headers: { ...(input.body ? { "content-type": "application/json" } : {}), ...(input.headers ?? {}) },
    body: input.body === undefined ? undefined : JSON.stringify(input.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
}

test("calendar invites parse and a reply stays behind human confirmation", async () => {
  assert.equal(invite?.uid, "uid-1");
  assert.equal(invite?.organizer, "org@example.test");
  const reply = buildCalendarReply(invite!, "decline", "owner@example.test");
  assert.match(reply, /METHOD:REPLY/);
  assert.match(reply, /PARTSTAT=DECLINED/);
  assert.equal(calendarInviteFromIcs("not a calendar"), null);

  const app = await startApp();
  const missing = await call(app, {
    method: "POST",
    path: "/api/mail/calendar-replies",
    headers: sendAuth,
    body: { messageId: "missing", mailboxId: "box-1", response: "accept", idempotency_key: "cal-missing" },
  });
  assert.equal(missing.status, 404);

  const prepared = await call(app, {
    method: "POST",
    path: "/api/mail/calendar-replies",
    headers: sendAuth,
    body: { messageId: "msg-1", mailboxId: "box-1", response: "accept", idempotency_key: "cal-1" },
  });
  assert.equal(prepared.status, 201);
  const unconfirmed = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${prepared.body.draftId}/send`,
    headers: sendAuth,
    body: { confirmed: false },
  });
  assert.equal(unconfirmed.status, 400);
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const sent = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${prepared.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.sent, true);
    assert.equal(sentMail.length, 1);
    assert.match(sentMail[0].icalendar ?? "", /METHOD:REPLY/);
    assert.match(sentMail[0].icalendar ?? "", /PARTSTAT=ACCEPTED/);
    assert.match(sentMail[0].text, /确认后才会发出/);
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
  app.close();
});

test("claim leases are exclusive across consumers and expire", async () => {
  clock = Date.parse("2026-12-02T00:00:00Z");
  const app = await startApp();
  const first = await call(app, {
    method: "POST",
    path: "/api/mail/claims",
    headers: readerAuth,
    body: { consumer: "worker-a", limit: 1, leaseSeconds: 30 },
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.claims.length, 1);
  assert.equal(first.body.claims[0].messageId, "m1");
  const second = await call(app, {
    method: "POST",
    path: "/api/mail/claims",
    headers: readerAuth,
    body: { consumer: "worker-b", limit: 10, leaseSeconds: 30 },
  });
  const secondIds = (second.body.claims as Array<{ messageId: string }>).map((claim) => claim.messageId);
  assert.deepEqual(secondIds, ["m2", "m3"]);
  const stolen = await call(app, {
    method: "POST",
    path: `/api/mail/claims/${first.body.claims[0].claimId}/complete`,
    headers: readerAuth,
    body: { consumer: "worker-b" },
  });
  assert.equal(stolen.status, 403);
  assert.equal(stolen.body.error, "consumer_mismatch");
  const done = await call(app, {
    method: "POST",
    path: `/api/mail/claims/${first.body.claims[0].claimId}/complete`,
    headers: readerAuth,
    body: { consumer: "worker-a" },
  });
  assert.equal(done.status, 200);
  const again = await call(app, {
    method: "POST",
    path: "/api/mail/claims",
    headers: readerAuth,
    body: { consumer: "worker-c", limit: 10, leaseSeconds: 30 },
  });
  assert.equal((again.body.claims as unknown[]).length, 0);
  clock += 31_000;
  const expired = await call(app, {
    method: "POST",
    path: `/api/mail/claims/${second.body.claims[0].claimId}/complete`,
    headers: readerAuth,
    body: { consumer: "worker-b" },
  });
  assert.equal(expired.status, 409);
  assert.equal(expired.body.error, "lease_expired");
  const reclaimed = await call(app, {
    method: "POST",
    path: "/api/mail/claims",
    headers: readerAuth,
    body: { consumer: "worker-c", limit: 10, leaseSeconds: 30 },
  });
  const reclaimedIds = (reclaimed.body.claims as Array<{ messageId: string }>).map((claim) => claim.messageId).sort();
  assert.deepEqual(reclaimedIds, ["m2", "m3"]);
  app.close();
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("signed webhooks cover reject, dry-run, submit success and failure without the body", async () => {
  webhookHits.length = 0;
  sentMail.length = 0;
  failTransport = false;
  process.env.WEBHOOK_URL = `http://127.0.0.1:${hookPort}/hook`;
  process.env.WEBHOOK_SECRET = "hook-secret";
  process.env.NX_INBOX_ALLOW_PRIVATE_WEBHOOKS = "true";
  const app = await startApp();
  try {
    const drafted = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: { mailboxId: "box-1", to: ["alice@example.test"], subject: "机密主题", text: "机密正文不应出现在 webhook", idempotency_key: "hook-1" },
    });
    assert.equal(drafted.status, 201, JSON.stringify(drafted.body));
    const rejected = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${drafted.body.draftId}/reject`,
      headers: sendAuth,
      body: {},
    });
    assert.equal(rejected.status, 200);
    await waitFor(() => webhookHits.length >= 1);
    assert.equal(webhookHits.length, 1);
    const payload = JSON.parse(webhookHits[0].body) as Record<string, string>;
    assert.equal(payload.event, "draft.rejected");
    assert.equal(payload.draftId, drafted.body.draftId);
    for (const key of ["text", "subject", "body", "token", "password", "html"]) {
      assert.equal(key in payload, false);
    }
    assert.equal(webhookHits[0].body.includes("机密"), false);
    const expected = signWebhook("hook-secret", webhookHits[0].timestamp, webhookHits[0].body);
    assert.equal(webhookHits[0].signature, `v1=${expected}`);
    assert.equal(createHmac("sha256", "hook-secret").update(`${webhookHits[0].timestamp}.${webhookHits[0].body}`).digest("hex"), expected);

    const dryDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: { mailboxId: "box-1", to: ["alice@example.test"], subject: "干跑", text: "干跑正文", idempotency_key: "hook-dry" },
    });
    const dry = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${dryDraft.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(dry.body.dryRun, true);
    await waitFor(() => webhookHits.length >= 2);
    assert.equal(JSON.parse(webhookHits.at(-1)!.body).event, "send.dry_run");
    assert.equal(sentMail.length, 0);

    process.env.NX_INBOX_SEND_DRY_RUN = "false";
    failTransport = true;
    const failDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: { mailboxId: "box-1", to: ["alice@example.test"], subject: "失败", text: "失败正文", idempotency_key: "hook-fail" },
    });
    const failed = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${failDraft.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(failed.status, 400);
    assert.equal(failed.body.error, "send_failed");
    await waitFor(() => webhookHits.length >= 3);
    assert.equal(JSON.parse(webhookHits.at(-1)!.body).event, "send.failed");
    assert.equal(webhookHits.at(-1)!.body.includes("失败正文"), false);
    failTransport = false;
    const okDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: { mailboxId: "box-1", to: ["alice@example.test"], subject: "成功", text: "成功正文", idempotency_key: "hook-ok" },
    });
    const ok = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${okDraft.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    await waitFor(() => webhookHits.length >= 4);
    const submitted = JSON.parse(webhookHits.at(-1)!.body) as { event: string; providerMessageId?: string };
    assert.equal(submitted.event, "send.submitted");
    assert.match(submitted.providerMessageId ?? "", /^smtp-/);
    assert.equal(webhookHits.at(-1)!.body.includes("成功正文"), false);
  } finally {
    failTransport = false;
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    delete process.env.WEBHOOK_URL;
    delete process.env.WEBHOOK_SECRET;
    delete process.env.NX_INBOX_ALLOW_PRIVATE_WEBHOOKS;
    app.close();
  }
});

test("outbound webhook retry loops never block /reject or /send HTTP responses", async () => {
  const { WebhookStore } = await import("./webhook-store.js");
  const webhookStore = await WebhookStore.open(
    process.env.NX_INBOX_AUTH_PATH!,
    Buffer.from(process.env.NX_INBOX_CREDENTIALS_KEY!, "hex"),
  );
  webhookStore.createWebhook({
    userId: "send-token",
    name: "Slow Retrying Hook",
    url: "https://slow-hook.example.test/hook",
    events: ["draft.rejected", "send.dry_run"],
    mailboxIds: [],
    includeSubject: false,
    includeText: false,
  });
  let fetchAttempts = 0;
  const app = await createApp({
    providers: registry,
    now: () => new Date(clock),
    webhookStore,
    webhookDeliverOptions: {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      retryDelaysMs: [0, 5000, 20000],
      fetchImpl: async () => {
        fetchAttempts += 1;
        return new Response("upstream down", { status: 500 });
      },
    },
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  try {
    const rejectDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: { mailboxId: "box-1", to: ["alice@example.test"], subject: "异步退回", text: "正文", idempotency_key: "nonblock-reject" },
    });
    const t0 = Date.now();
    const rejected = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${rejectDraft.body.draftId}/reject`,
      headers: sendAuth,
      body: {},
    });
    assert.equal(rejected.status, 200);
    assert.ok(Date.now() - t0 < 500, `reject blocked for ${Date.now() - t0}ms`);

    const sendDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: { mailboxId: "box-1", to: ["alice@example.test"], subject: "异步发送", text: "正文", idempotency_key: "nonblock-send" },
    });
    const t1 = Date.now();
    const sent = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${sendDraft.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(sent.status, 200);
    assert.ok(Date.now() - t1 < 500, `send blocked for ${Date.now() - t1}ms`);
    await waitFor(() => fetchAttempts >= 2);
  } finally {
    app.close();
    webhookStore.close();
  }
});

test("llm review stays silent unless fully configured, then blocks an off-topic reply without sending", async () => {
  llmHits.length = 0;
  sentMail.length = 0;
  const app = await startApp();
  const drafted = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sendAuth,
    body: { mailboxId: "box-1", to: ["alice@example.test"], subject: "报价", text: "明天发你。", idempotency_key: "llm-off", replyToMessageId: "msg-1" },
  });
  const skipped = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${drafted.body.draftId}/send`,
    headers: sendAuth,
    body: { confirmed: true },
  });
  assert.equal(skipped.body.dryRun, true);
  assert.equal(llmHits.length, 0);

  process.env.NX_INBOX_LLM_REVIEW = "true";
  const partial = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${drafted.body.draftId}/send`,
    headers: sendAuth,
    body: { confirmed: true },
  });
  assert.equal(partial.body.dryRun, true);
  assert.equal(llmHits.length, 0);

  process.env.NX_INBOX_LLM_BASE_URL = `http://127.0.0.1:${hookPort}`;
  process.env.NX_INBOX_LLM_API_KEY = "llm-key";
  process.env.NX_INBOX_LLM_MODEL = "review-model";
  llmOnTopic = false;
  try {
    const blocked = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${drafted.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.body.error, "llm_off_topic");
    assert.equal(llmHits.length, 1);
    assert.match(llmHits[0], /请参加计划会/);
    assert.equal(sentMail.length, 0);
    llmOnTopic = true;
    const allowed = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${drafted.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(allowed.body.dryRun, true);
    assert.equal(llmHits.length, 2);
    process.env.NX_INBOX_SEND_DRY_RUN = "false";
    const sent = await call(app, {
      method: "POST", path: `/api/mail/drafts/${drafted.body.draftId}/send`,
      headers: sendAuth, body: { confirmed: true },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.sent, true);
    assert.equal(llmHits.length, 3);
    llmOnTopic = false;
    const replay = await call(app, {
      method: "POST", path: `/api/mail/drafts/${drafted.body.draftId}/send`,
      headers: sendAuth, body: { confirmed: true },
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.providerMessageId, sent.body.providerMessageId);
    assert.equal(llmHits.length, 3);
    assert.equal(sentMail.length, 1);
    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    try {
      for (const status of ["sending", "send_unknown", "rejected", "expired"]) {
        const created = await call(app, {
          method: "POST", path: "/api/mail/drafts", headers: sendAuth,
          body: { mailboxId: "box-1", to: ["alice@example.test"], subject: `Status ${status}`, text: "A reply", replyToMessageId: "msg-1" },
        });
        assert.equal(created.status, 201);
        db.prepare("UPDATE drafts SET status=? WHERE id=?").run(status, created.body.draftId);
        const blocked = await call(app, {
          method: "POST", path: `/api/mail/drafts/${created.body.draftId}/send`, headers: sendAuth,
          body: { confirmed: true },
        });
        assert.equal(blocked.status, status === "sending" || status === "send_unknown" ? 409 : 400);
        assert.equal(
          blocked.body.error,
          status === "sending"
            ? "send_in_progress"
            : status === "send_unknown"
              ? "send_outcome_unknown"
              : "draft_not_sendable",
        );
        assert.equal(llmHits.length, 3);
      }
    } finally { db.close(); }
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    delete process.env.NX_INBOX_LLM_REVIEW;
    delete process.env.NX_INBOX_LLM_BASE_URL;
    delete process.env.NX_INBOX_LLM_API_KEY;
    delete process.env.NX_INBOX_LLM_MODEL;
  }
  app.close();
});

test("local send rules and recipient allowlists reject before external LLM review", async () => {
  const accounts = await import("./accounts.js");
  await accounts.initializeAccounts();
  process.env.NX_INBOX_LLM_REVIEW = "true";
  process.env.NX_INBOX_LLM_BASE_URL = `http://127.0.0.1:${hookPort}`;
  process.env.NX_INBOX_LLM_API_KEY = "llm-key";
  process.env.NX_INBOX_LLM_MODEL = "review-model";
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  llmOnTopic = true;
  const app = await startApp();
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const audit = new Database(process.env.NX_INBOX_AUDIT_PATH!);
  const draftBody = { mailboxId: "box-1", to: ["alice@example.test"], subject: "Local review order", text: "A complete reply", replyToMessageId: "msg-1" };
  const prepare = (overrides: Record<string, unknown> = {}) => call(app, {
    method: "POST", path: "/api/mail/drafts", headers: sendAuth, body: { ...draftBody, ...overrides },
  });
  const send = (draftId: string) => call(app, {
    method: "POST", path: `/api/mail/drafts/${draftId}/send`, headers: sendAuth, body: { confirmed: true, dryRun: true },
  });
  try {
    const original = await prepare();
    assert.equal(original.status, 201);
    const sent = await call(app, {
      method: "POST", path: `/api/mail/drafts/${original.body.draftId}/send`, headers: sendAuth, body: { confirmed: true },
    });
    assert.equal(sent.body.sent, true);
    const llmBefore = llmHits.length;
    const smtpBefore = sentMail.length;
    llmOnTopic = false;
    for (const code of ["empty_body", "leftover_placeholder", "claimed_attachment", "duplicate", "recipient_not_allowlisted"]) {
      const overrides: Record<string, unknown> = code === "duplicate" ? {} : { subject: code };
      if (code === "leftover_placeholder") overrides.text = "Hello {name}";
      if (code === "claimed_attachment") overrides.text = "Please see the attached file.";
      if (code === "recipient_not_allowlisted") {
        overrides.bcc = ["blocked@example.test"];
        db.prepare("INSERT INTO allowlist_scopes (mailbox_id, enabled) VALUES ('', 1)").run();
        db.prepare("INSERT INTO allowlist_entries (mailbox_id, address) VALUES ('', ?)").run("alice@example.test");
      }
      const prepared = await prepare(overrides);
      assert.equal(prepared.status, 201);
      const draftId = prepared.body.draftId;
      if (code === "empty_body") db.prepare("UPDATE drafts SET text_cipher=NULL WHERE id=?").run(draftId);
      const rejected = await send(draftId);
      assert.equal(rejected.status, 400, code);
      assert.equal(rejected.body.error, code);
      assert.equal(llmHits.length, llmBefore, code);
      assert.equal(sentMail.length, smtpBefore, code);
      assert.deepEqual(audit.prepare("SELECT action, json_extract(metadata, '$.reason') AS reason FROM audit WHERE json_extract(metadata, '$.draftId')=? AND action='send_rejected'").all(draftId), [{ action: "send_rejected", reason: code }]);
      assert.deepEqual(db.prepare("SELECT status FROM drafts WHERE id=?").get(draftId), { status: "prepared" });
    }
    llmOnTopic = true;
    const allowed = await prepare({ subject: "Allowed dry run" });
    const dryRun = await send(allowed.body.draftId);
    assert.equal(dryRun.body.dryRun, true);
    assert.equal(llmHits.length, llmBefore + 1);
    assert.equal(sentMail.length, smtpBefore);
  } finally {
    db.exec("DELETE FROM allowlist_entries WHERE mailbox_id=''; DELETE FROM allowlist_scopes WHERE mailbox_id='';");
    db.close();
    audit.close();
    app.close();
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    delete process.env.NX_INBOX_LLM_REVIEW;
    delete process.env.NX_INBOX_LLM_BASE_URL;
    delete process.env.NX_INBOX_LLM_API_KEY;
    delete process.env.NX_INBOX_LLM_MODEL;
  }
});

test("reviewOutboundDraft returns unavailable on HTTP, network, or parse failure", async () => {
  process.env.NX_INBOX_LLM_REVIEW = "true";
  process.env.NX_INBOX_LLM_BASE_URL = "https://llm.example.test";
  process.env.NX_INBOX_LLM_API_KEY = "llm-key";
  process.env.NX_INBOX_LLM_MODEL = "review-model";
  const draft = { subject: "报价", text: "明天发你。", mailboxId: "box-1" };
  try {
    assert.equal(
      await reviewOutboundDraft(draft, async () => undefined, async () => new Response("down", { status: 503 })),
      "unavailable",
    );
    assert.equal(
      await reviewOutboundDraft(
        draft,
        async () => undefined,
        async () => new Response(JSON.stringify({ choices: [{ message: { content: "not json" } }] }), { status: 200 }),
      ),
      "unavailable",
    );
    assert.equal(
      await reviewOutboundDraft(draft, async () => undefined, async () => {
        throw new Error("network down");
      }),
      "unavailable",
    );
    assert.equal(
      await reviewOutboundDraft(
        { ...draft, replyToMessageId: "msg-1" },
        async () => {
          throw new Error("imap read failed");
        },
        async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"onTopic":true}' } }] }), { status: 200 }),
      ),
      "unavailable",
    );
  } finally {
    delete process.env.NX_INBOX_LLM_REVIEW;
    delete process.env.NX_INBOX_LLM_BASE_URL;
    delete process.env.NX_INBOX_LLM_API_KEY;
    delete process.env.NX_INBOX_LLM_MODEL;
  }
});

test("readSource failure blocks send by default and respects NX_INBOX_LLM_REVIEW_FAIL_OPEN=true", async () => {
  const failingReadProvider: Provider = {
    ...provider,
    async read(id) {
      if (id === "msg-fail") throw new Error("upstream read timeout");
      return id === "msg-1" ? message : null;
    },
  };
  const prevRead = failingReadProvider.read;
  let shouldThrow = false;
  failingReadProvider.read = async (id, mailboxId) => {
    if (shouldThrow) throw new Error("upstream read timeout");
    return prevRead(id, mailboxId);
  };
  const failRegistry = new ProviderRegistry([], false, false, [failingReadProvider]);
  const app = await createApp({ providers: failRegistry, now: () => new Date(clock) });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  process.env.NX_INBOX_LLM_REVIEW = "true";
  process.env.NX_INBOX_LLM_BASE_URL = `http://127.0.0.1:${hookPort}`;
  process.env.NX_INBOX_LLM_API_KEY = "llm-key";
  process.env.NX_INBOX_LLM_MODEL = "review-model";
  delete process.env.NX_INBOX_LLM_REVIEW_FAIL_OPEN;
  try {
    const drafted = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: { mailboxId: "box-1", to: ["alice@example.test"], subject: "Re: 报价", text: "明天发你。", replyToMessageId: "msg-1", idempotency_key: "read-fail-1" },
    });
    assert.equal(drafted.status, 201);
    shouldThrow = true;
    const blocked = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${drafted.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.body.error, "llm_review_unavailable");

    process.env.NX_INBOX_LLM_REVIEW_FAIL_OPEN = "true";
    const allowed = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${drafted.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.dryRun, true);
  } finally {
    delete process.env.NX_INBOX_LLM_REVIEW;
    delete process.env.NX_INBOX_LLM_BASE_URL;
    delete process.env.NX_INBOX_LLM_API_KEY;
    delete process.env.NX_INBOX_LLM_MODEL;
    delete process.env.NX_INBOX_LLM_REVIEW_FAIL_OPEN;
    app.close();
  }
});

after(() => {
  hooks.close();
  rmSync(directory, { recursive: true, force: true });
});
