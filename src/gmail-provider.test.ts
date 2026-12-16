import assert from "node:assert/strict";
import { buildRfc822, GmailApiProvider } from "./gmail-provider.js";
import {
  ATTACHMENT_BYTE_LIMIT,
  AttachmentTooLargeError,
  MailboxActionError,
  buildSentCopyRaw,
  type OutgoingMail,
} from "./providers.js";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { simpleParser } from "mailparser";

test("RFC822 builders reject injected headers in every header field", () => {
  const mail: OutgoingMail = {
    from: "sender@example.test",
    to: ["Alice <alice@example.test>"],
    cc: [],
    bcc: [],
    subject: "Safe subject",
    text: "Body",
    inReplyTo: "<orig@example.test>",
    references: ["<root@example.test>", "<orig@example.test>"],
  };
  for (const build of [buildRfc822, buildSentCopyRaw]) {
    const built = build(mail);
    assert.match(built, /To: Alice <alice@example.test>\r\n/);
    assert.match(built, /In-Reply-To: <orig@example\.test>\r\n/);
    assert.match(built, /References: <root@example\.test> <orig@example\.test>\r\n/);
    for (const injected of ["\r\nBcc: evil@example.test", "\nBcc: evil@example.test", "\rBcc: evil@example.test", "\0hidden"]) {
      for (const field of ["from", "subject", "to", "cc", "bcc", "inReplyTo", "references"] as const) {
        const value = `a@example.test${injected}`;
        assert.throws(
          () =>
            build({
              ...mail,
              [field]: field === "from" || field === "subject" || field === "inReplyTo" ? value : [value],
            }),
          /control characters/,
        );
      }
    }
  }
});

test("Gmail RFC822 with attachments is multipart/mixed and preserves attachment bytes", async () => {
  const raw = buildRfc822({
    from: "sender@example.test",
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Report",
    text: "Message body",
    icalendar: "BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nEND:VCALENDAR\r\n",
    attachments: [{ filename: "report.txt", contentType: "text/plain", content: Buffer.from("attachment body") }],
  });
  assert.match(raw, /Content-Type: multipart\/mixed; boundary=/);
  assert.match(raw, /Content-Type: multipart\/alternative; boundary=/);
  assert.match(raw, /Content-Type: text\/calendar; charset=utf-8; method=REPLY/);
  assert.match(raw, /Content-Disposition: attachment; filename="report\.txt"/);
  const parsed = await simpleParser(raw);
  assert.equal(parsed.text, "Message body");
  const attachment = parsed.attachments.find((part) => part.filename === "report.txt");
  assert.equal(attachment?.content.toString(), "attachment body");
});
const directory = mkdtempSync(join(tmpdir(), "nx-inbox-gmail-"));
process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
process.env.NX_INBOX_AUDIT_PATH = join(directory, "audit.sqlite");
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_CREDENTIALS_KEY = "0".repeat(64);
process.env.NX_INBOX_API_TOKEN = "reader-secret-token";
process.env.NX_INBOX_SEND_TOKEN = "send-secret-token";
delete process.env.NX_INBOX_SEND_DRY_RUN;
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.GOOGLE_CLIENT_SECRET;
delete process.env.GOOGLE_REDIRECT_URI;
delete process.env.CLAMAV_HOST;
delete process.env.WEBHOOK_URL;
delete process.env.NX_INBOX_LLM_REVIEW;

const { createApp } = await import("./server.js");
const accounts = await import("./accounts.js");
const gmail = await import("./gmail-provider.js");
await accounts.initializeAccounts();

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

function seed(): void {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at) VALUES (?,?,?,?,?)").run("user-a", "a@example.invalid", "", 1, "");
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash("session-a"), "user-a", Date.now() + 60_000);
  db.close();
}
seed();

const sessionA = { cookie: "nx_inbox_session=session-a" };
const sendAuth = { authorization: "Bearer send-secret-token", cookie: "nx_inbox_session=session-a" };
const requestPaths: string[] = [];
const modifyBodies: unknown[] = [];
const messageFormats: string[] = [];
const sentRawBodies: string[] = [];
const sentPayloads: Array<{ raw?: string; threadId?: string }> = [];
let failRefresh = false;
let oversizedAttachment = false;
let actualOversizedAttachment = false;
let remoteAttachment = false;

function fakeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const fake = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  requestPaths.push(`${req.method} ${url.pathname}`);
  if (req.method === "POST" && url.pathname === "/token") {
    const raw = await readBody(req);
    const params = new URLSearchParams(raw);
    if (failRefresh || params.get("refresh_token") === "stale-token") {
      fakeJson(res, 400, { error: "invalid_grant" });
      return;
    }
    fakeJson(res, 200, {
      access_token: "google-access-token",
      refresh_token: params.get("grant_type") === "authorization_code" ? "refresh-from-google" : params.get("refresh_token"),
      expires_in: 3600,
      scope: gmail.GMAIL_OAUTH_SCOPE,
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/userinfo") {
    fakeJson(res, 200, { email: "owner@gmail.example" });
    return;
  }
  if (req.method === "GET" && url.pathname === "/gmail/v1/users/me/labels") {
    fakeJson(res, 200, { labels: [
      { id: "INBOX", name: "INBOX" },
      { id: "SENT", name: "SENT" },
      { id: "DRAFT", name: "DRAFT" },
      { id: "SPAM", name: "SPAM" },
      { id: "TRASH", name: "TRASH" },
      { id: "Projects", name: "Projects" },
      { id: "CATEGORY_PROMOTIONS", name: "Promotions" },
    ] });
    return;
  }
  if (req.method === "GET" && url.pathname === "/gmail/v1/users/me/messages") {
    fakeJson(res, 200, { messages: [{ id: "gm-1" }] });
    return;
  }
  if (req.method === "GET" && url.pathname === "/gmail/v1/users/me/messages/gm-1") {
    const format = url.searchParams.get("format");
    messageFormats.push(format ?? "");
    if (format === "metadata") {
      fakeJson(res, 200, {
        id: "gm-1",
        threadId: "thread-1",
        labelIds: ["INBOX", "UNREAD"],
        internalDate: "1764489600000",
        payload: { headers: [{ name: "Subject", value: "季度财务报告" }, { name: "From", value: "finance@gmail.example" }] },
      });
      return;
    }
    const ics = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:meet-1\r\nSUMMARY:计划会\r\nORGANIZER:mailto:org@gmail.example\r\nDTSTART:20261202T010000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    const actualLarge = actualOversizedAttachment ? Buffer.alloc(ATTACHMENT_BYTE_LIMIT + 1, 1) : Buffer.from("report bytes");
    fakeJson(res, 200, {
      id: "gm-1",
      threadId: "thread-1",
      labelIds: ["INBOX", "UNREAD"],
      internalDate: "1764489600000",
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "Subject", value: "季度财务报告" },
          { name: "From", value: "finance@gmail.example" },
          { name: "To", value: "owner@gmail.example" },
          { name: "Message-ID", value: "<gm-1-orig@gmail.example>" },
          { name: "References", value: "<gm-0-root@gmail.example>" },
        ],
        parts: [
          { mimeType: "text/plain", body: { data: Buffer.from("这是 Gmail 正文。", "utf8").toString("base64url") } },
          {
            mimeType: "text/calendar",
            filename: "invite.ics",
            body: { size: Buffer.byteLength(ics), data: Buffer.from(ics, "utf8").toString("base64url") },
          },
          {
            mimeType: "application/pdf",
            filename: "report.pdf",
            body: remoteAttachment
              ? { size: actualLarge.length, attachmentId: "att-1" }
              : {
                  size: oversizedAttachment ? ATTACHMENT_BYTE_LIMIT + 1 : actualOversizedAttachment ? 1 : actualLarge.length,
                  data: actualLarge.toString("base64url"),
                },
          },
        ],
      },
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/gmail/v1/users/me/threads/thread-1") {
    fakeJson(res, 200, { messages: [
      { id: "gm-1", internalDate: "1764489600000", labelIds: ["INBOX", "UNREAD"], payload: { headers: [{ name: "Subject", value: "Later" }, { name: "From", value: "later@example.test" }] } },
      { id: "gm-first", internalDate: "1764489500000", labelIds: ["INBOX"], payload: { headers: [{ name: "Subject", value: "Earlier" }, { name: "From", value: "first@example.test" }] } },
    ] });
    return;
  }
  if (req.method === "GET" && url.pathname === "/gmail/v1/users/me/messages/gm-1/attachments/att-1") {
    fakeJson(res, 200, { data: Buffer.from("remote attachment bytes").toString("base64url") });
    return;
  }
  if (req.method === "POST" && url.pathname === "/gmail/v1/users/me/messages/gm-1/modify") {
    modifyBodies.push(JSON.parse(await readBody(req)));
    fakeJson(res, 200, { id: "gm-1" });
    return;
  }
  if (req.method === "POST" && url.pathname === "/gmail/v1/users/me/messages/send") {
    const payload = JSON.parse(await readBody(req)) as { raw?: string; threadId?: string };
    sentRawBodies.push(payload.raw ?? "");
    sentPayloads.push(payload);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "sent-1" }));
    return;
  }
  fakeJson(res, 404, { error: "not_found", path: url.pathname });
});

await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
const port = (fake.address() as { port: number }).port;
gmail.setGmailEndpointsOverride({
  authorize: `http://127.0.0.1:${port}/oauth/authorize`,
  token: `http://127.0.0.1:${port}/token`,
  api: `http://127.0.0.1:${port}/gmail/v1`,
  userinfo: `http://127.0.0.1:${port}/userinfo`,
});

const gmailProvider = new GmailApiProvider({
  connectionId: "gmail-test",
  address: "owner@gmail.example",
  refreshToken: "test-refresh-token",
  clientId: "test-client",
  clientSecret: "test-secret",
});
const gmailMessageId = `gmail-test-msg-${Buffer.from("gm-1").toString("base64url")}`;
const gmailInboxId = `gmail-test-${Buffer.from("INBOX").toString("base64url")}`;

test("Gmail mailboxes include connection identity and folder roles", async () => {
  const boxes = await gmailProvider.listMailboxes();
  const roleFor = (id: string) => boxes.find((box) => box.displayName === id)?.folderRole;
  assert.equal(boxes.find((box) => box.displayName === "INBOX")?.connectionId, "gmail-test");
  assert.equal(roleFor("INBOX"), "inbox");
  assert.equal(roleFor("SENT"), "sent");
  assert.equal(roleFor("DRAFT"), "drafts");
  assert.equal(roleFor("SPAM"), "junk");
  assert.equal(roleFor("TRASH"), "other");
  assert.equal(roleFor("Projects"), "other");
});

test("Gmail includeBody searches plain text and attachment download enforces the byte limit", async () => {
  const results = await gmailProvider.search("Gmail 正文", gmailInboxId, { includeBody: true });
  assert.equal(messageFormats.at(-1), "full");
  assert.equal(results.length, 1);
  const attachment = await gmailProvider.downloadAttachment(gmailMessageId, gmailInboxId, 1);
  assert.equal(attachment?.name, "report.pdf");
  assert.equal(attachment?.content.toString(), "report bytes");

  remoteAttachment = true;
  try {
    const fetched = await gmailProvider.downloadAttachment(gmailMessageId, gmailInboxId, 1);
    assert.equal(fetched?.content.toString(), "remote attachment bytes");
  } finally {
    remoteAttachment = false;
  }

  oversizedAttachment = true;
  try {
    await assert.rejects(
      gmailProvider.downloadAttachment(gmailMessageId, gmailInboxId, 1),
      (error: unknown) => error instanceof AttachmentTooLargeError,
    );
  } finally {
    oversizedAttachment = false;
  }
  actualOversizedAttachment = true;
  try {
    await assert.rejects(
      gmailProvider.downloadAttachment(gmailMessageId, gmailInboxId, 1),
      (error: unknown) => error instanceof AttachmentTooLargeError,
    );
  } finally {
    actualOversizedAttachment = false;
  }
});

test("Gmail listThread returns chronological thread messages", async () => {
  const thread = await gmailProvider.listThread(gmailMessageId, gmailInboxId);
  assert.deepEqual(thread.map((message) => message.subject), ["Earlier", "Later"]);
  assert.equal(thread[0]?.from, "first@example.test");
  assert.equal(thread[1]?.unread, true);
  assert.ok(thread.every((message) => message.mailboxId === gmailInboxId));
});

test("Gmail organize stars, unstars, and moves without adding SPAM", async () => {
  const start = modifyBodies.length;
  const projectsId = `gmail-test-${Buffer.from("Projects").toString("base64url")}`;
  await gmailProvider.organize(gmailMessageId, gmailInboxId, "mark_read");
  await gmailProvider.organize(gmailMessageId, gmailInboxId, "archive");
  await gmailProvider.organize(gmailMessageId, gmailInboxId, "junk");
  await gmailProvider.organize(gmailMessageId, gmailInboxId, "star");
  await gmailProvider.organize(gmailMessageId, gmailInboxId, "unstar");
  await gmailProvider.organize(gmailMessageId, gmailInboxId, "move", { destinationMailboxId: projectsId });
  await gmailProvider.organize(gmailMessageId, gmailInboxId, "move", { destinationMailboxId: gmailInboxId });
  assert.deepEqual(modifyBodies.slice(start), [
    { removeLabelIds: ["UNREAD"] },
    { removeLabelIds: ["INBOX"] },
    { addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] },
    { addLabelIds: ["STARRED"] },
    { removeLabelIds: ["STARRED"] },
    { addLabelIds: ["Projects"], removeLabelIds: ["INBOX"] },
    { addLabelIds: ["INBOX"], removeLabelIds: [] },
  ]);
  await assert.rejects(
    gmailProvider.organize(gmailMessageId, gmailInboxId, "move", { destinationMailboxId: "other-connection-" + Buffer.from("Projects").toString("base64url") }),
    (error: unknown) => error instanceof MailboxActionError && error.code === "folder_missing",
  );
  await assert.rejects(
    gmailProvider.organize(gmailMessageId, gmailInboxId, "move", {
      destinationMailboxId: `gmail-test-${Buffer.from("Missing").toString("base64url")}`,
    }),
    (error: unknown) => error instanceof MailboxActionError && error.code === "folder_missing",
  );
});

test("Gmail deliver sends attachment data in its raw multipart message", async () => {
  const before = sentRawBodies.length;
  await gmailProvider.sendTransport()({
    from: "owner@gmail.example",
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Attached report",
    text: "See attached",
    attachments: [{ filename: "report.txt", contentType: "text/plain", content: Buffer.from("attached payload") }],
  });
  const parsed = await simpleParser(Buffer.from(sentRawBodies[before] ?? "", "base64url").toString("utf8"));
  assert.equal(parsed.attachments[0]?.filename, "report.txt");
  assert.equal(parsed.attachments[0]?.content.toString(), "attached payload");
});

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

async function call(app: HttpServer, input: { method?: string; path: string; headers?: Record<string, string>; body?: unknown }): Promise<{ status: number; headers: Headers; body: Record<string, any> }> {
  const response = await fetch(`http://127.0.0.1:${(app.address() as { port: number }).port}${input.path}`, {
    method: input.method ?? "GET",
    headers: { ...(input.body ? { "content-type": "application/json" } : {}), ...(input.headers ?? {}) },
    body: input.body === undefined ? undefined : JSON.stringify(input.body),
    redirect: "manual",
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) as Record<string, any> : {} };
}

async function startApp(): Promise<HttpServer> {
  const app = await createApp();
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  return app;
}

test("google connect explains missing env vars and stays available", async () => {
  const app = await startApp();
  const status = await call(app, { path: "/api/account/oauth/status", headers: sessionA });
  assert.equal(status.status, 200);
  assert.equal(status.body.google.configured, false);
  assert.deepEqual(status.body.google.missing, ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"]);
  const start = await call(app, { path: "/api/account/oauth/google/start", headers: sessionA });
  assert.equal(start.status, 503);
  assert.equal(start.body.error, "oauth_not_configured");
  assert.deepEqual(start.body.missing, ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"]);
  assert.match(start.body.message, /GOOGLE_CLIENT_ID/);
  assert.match(start.body.message, /GOOGLE_CLIENT_SECRET/);
  assert.match(start.body.message, /GOOGLE_REDIRECT_URI/);
  app.close();
});

test("google authorize url is session-bound and does not leak the client secret", async () => {
  process.env.GOOGLE_CLIENT_ID = "google-client";
  process.env.GOOGLE_CLIENT_SECRET = "google-secret";
  process.env.GOOGLE_REDIRECT_URI = `http://127.0.0.1:${port}/api/account/oauth/google/callback`;
  const app = await startApp();
  const anonymous = await call(app, { path: "/api/account/oauth/google/start" });
  assert.equal(anonymous.status, 401);
  const start = await call(app, { path: "/api/account/oauth/google/start", headers: sessionA });
  assert.equal(start.status, 200);
  const authorizeUrl = new URL(start.body.authorizeUrl);
  assert.equal(authorizeUrl.searchParams.get("client_id"), "google-client");
  assert.equal(authorizeUrl.searchParams.get("redirect_uri"), process.env.GOOGLE_REDIRECT_URI);
  assert.equal(authorizeUrl.searchParams.get("access_type"), "offline");
  assert.equal(authorizeUrl.searchParams.get("prompt"), "consent");
  assert.equal(authorizeUrl.searchParams.get("response_type"), "code");
  assert.ok(authorizeUrl.searchParams.get("state"));
  assert.equal(start.body.authorizeUrl.includes("google-secret"), false);
  app.close();
});

test("an unknown google state stores nothing", async () => {
  const app = await startApp();
  const callback = await call(app, {
    path: "/api/account/oauth/google/callback?code=good-code&state=missing",
    headers: sessionA,
  });
  assert.equal(callback.status, 302);
  assert.match(callback.headers.get("location") ?? "", /oauth=state_invalid/);
  assert.match(callback.headers.get("location") ?? "", /provider=google/);
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const count = (db.prepare("SELECT COUNT(*) AS count FROM user_oauth_connections").get() as { count: number }).count;
  db.close();
  assert.equal(count, 0);
  app.close();
});

test("google callback stores an encrypted refresh token and the real api can list, read, organize and send through review", async () => {
  const app = await startApp();
  const start = await call(app, { path: "/api/account/oauth/google/start", headers: sessionA });
  const state = new URL(start.body.authorizeUrl).searchParams.get("state");
  const callback = await call(app, {
    path: `/api/account/oauth/google/callback?code=good-code&state=${encodeURIComponent(state ?? "")}`,
    headers: sessionA,
  });
  assert.equal(callback.status, 302);
  assert.match(callback.headers.get("location") ?? "", /oauth=connected/);
  assert.match(callback.headers.get("location") ?? "", /provider=google/);
  const file = readFileSync(process.env.NX_INBOX_AUTH_PATH!);
  assert.equal(file.includes("refresh-from-google"), false);
  assert.equal(file.includes("google-access-token"), false);
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const row = db.prepare("SELECT provider, address, status, tenant FROM user_oauth_connections").get() as { provider: string; address: string; status: string; tenant: string };
  db.close();
  assert.equal(row.provider, "google");
  assert.equal(row.address, "owner@gmail.example");
  assert.equal(row.status, "connected");
  assert.equal(row.tenant, "google");

  const mailboxes = await call(app, { path: "/api/mail/mailboxes", headers: sessionA });
  const boxes = mailboxes.body.mailboxes as Array<{ id: string; displayName: string; address: string }>;
  assert.equal(boxes.some((box) => box.displayName === "Promotions"), false);
  const inbox = boxes.find((box) => box.displayName === "INBOX");
  assert.ok(inbox);
  assert.equal(inbox.address, "owner@gmail.example");

  const search = await call(app, { path: `/api/mail/search?query=${encodeURIComponent("财务")}&mailboxId=${encodeURIComponent(inbox.id)}`, headers: sessionA });
  assert.equal(search.status, 200);
  const message = (search.body.messages as Array<{ id: string; subject: string; unread: boolean }>)[0];
  assert.equal(message.subject, "季度财务报告");
  assert.equal(message.unread, true);

  const read = await call(app, { path: `/api/mail/messages/${encodeURIComponent(message.id)}?mailboxId=${encodeURIComponent(inbox.id)}`, headers: sessionA });
  assert.equal(read.body.message.text, "这是 Gmail 正文。");
  assert.equal(read.body.message.calendar.uid, "meet-1");
  assert.equal(read.body.message.calendar.organizer, "org@gmail.example");
  assert.equal(JSON.stringify(read.body).includes("refresh-from-google"), false);

  const organized = await call(app, {
    method: "POST",
    path: `/api/mail/messages/${encodeURIComponent(message.id)}/organize`,
    headers: sessionA,
    body: { mailboxId: inbox.id, action: "mark_read" },
  });
  assert.equal(organized.status, 200);
  assert.deepEqual(modifyBodies.at(-1), { removeLabelIds: ["UNREAD"] });

  const sendsBefore = requestPaths.filter((entry) => entry.includes("/messages/send")).length;
  const drafted = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sessionA,
    body: { mailboxId: inbox.id, to: ["alice@example.test"], subject: "回复", text: "收到。", idempotency_key: "gmail-draft-1" },
  });
  assert.equal(drafted.status, 201);
  const dry = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${drafted.body.draftId}/send`,
    headers: sessionA,
    body: { confirmed: true },
  });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.dryRun, true);
  assert.equal(dry.body.sent, false);
  assert.equal(requestPaths.filter((entry) => entry.includes("/messages/send")).length, sendsBefore);

  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const draftedLive = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: { mailboxId: inbox.id, to: ["alice@example.test"], subject: "正式回复", text: "确认收到。", idempotency_key: "gmail-draft-live" },
    });
    const sent = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftedLive.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.sent, true);
    assert.match(String(sent.body.providerMessageId), /^gmail-sent-/);
    assert.equal(requestPaths.filter((entry) => entry.includes("/messages/send")).length, sendsBefore + 1);

    const bogusReply = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: {
        mailboxId: inbox.id,
        to: ["finance@gmail.example"],
        subject: "Re: 季度财务报告",
        text: "不存在的原邮件",
        replyToMessageId: "bogus-id-xyz",
        idempotency_key: "gmail-draft-bogus-reply",
      },
    });
    assert.equal(bogusReply.status, 404);
    assert.equal(bogusReply.body.error, "not_found");

    const connId = inbox.id.slice(0, inbox.id.lastIndexOf("-"));
    const realGmailMsgId = `${connId}-msg-${Buffer.from("gm-1", "utf8").toString("base64url")}`;
    const replyDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: {
        mailboxId: inbox.id,
        to: ["finance@gmail.example"],
        subject: "Re: 季度财务报告",
        text: "收到，已核对。",
        replyToMessageId: realGmailMsgId,
        idempotency_key: "gmail-draft-threaded-reply",
      },
    });
    assert.equal(replyDraft.status, 201, JSON.stringify(replyDraft.body));
    assert.equal(replyDraft.body.replyToMessageId, realGmailMsgId);
    assert.equal(replyDraft.body.inReplyTo, "<gm-1-orig@gmail.example>");
    assert.deepEqual(replyDraft.body.references, ["<gm-0-root@gmail.example>", "<gm-1-orig@gmail.example>"]);
    assert.equal(replyDraft.body.threadId, "thread-1");

    const draftDetail = await call(app, {
      path: `/api/mail/drafts/${replyDraft.body.draftId}`,
      headers: sendAuth,
    });
    assert.equal(draftDetail.status, 200);
    assert.equal(draftDetail.body.draft.replyToMessageId, realGmailMsgId);
    assert.equal(draftDetail.body.draft.inReplyTo, "<gm-1-orig@gmail.example>");
    assert.deepEqual(draftDetail.body.draft.references, ["<gm-0-root@gmail.example>", "<gm-1-orig@gmail.example>"]);
    assert.equal(draftDetail.body.draft.threadId, "thread-1");

    const replySent = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${replyDraft.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(replySent.status, 200, JSON.stringify(replySent.body));
    assert.equal(replySent.body.sent, true);
    const lastPayload = sentPayloads.at(-1)!;
    assert.equal(lastPayload.threadId, "thread-1");
    const rawDecoded = Buffer.from(lastPayload.raw ?? "", "base64url").toString("utf8");
    assert.match(rawDecoded, /In-Reply-To: <gm-1-orig@gmail\.example>\r\n/);
    assert.match(rawDecoded, /References: <gm-0-root@gmail\.example> <gm-1-orig@gmail\.example>\r\n/);
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
  app.close();
});

test("a failed google refresh marks needs_reauth and does not echo the token", async () => {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const row = db.prepare("SELECT id FROM user_oauth_connections WHERE provider='google'").get() as { id: string };
  const { createCipheriv, randomBytes } = await import("node:crypto");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 0), nonce);
  const ciphertext = Buffer.concat([cipher.update("stale-token", "utf8"), cipher.final()]);
  const packed = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
  db.prepare("UPDATE user_oauth_connections SET refresh_token_cipher=? WHERE id=?").run(packed, row.id);
  db.close();
  failRefresh = false;
  const app = await startApp();
  const inboxId = `${row.id}-${Buffer.from("INBOX", "utf8").toString("base64url")}`;
  const failed = await call(app, { path: `/api/mail/search?query=&mailboxId=${encodeURIComponent(inboxId)}`, headers: sessionA });
  assert.equal(failed.status, 400);
  assert.equal(failed.body.error, gmail.GMAIL_CONNECTION_FAILED);
  assert.equal(JSON.stringify(failed.body).includes("stale-token"), false);
  const after = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const status = after.prepare("SELECT status, last_error FROM user_oauth_connections WHERE id=?").get(row.id) as { status: string; last_error: string };
  after.close();
  assert.equal(status.status, "needs_reauth");
  assert.equal(status.last_error, "Google authorization requires reconnection");
  app.close();
});

test("GmailApiProvider coalesces concurrent token refreshes and ignores transient 503/429 for onAuthorizationLost", async () => {
  let tokenHits = 0;
  let tokenStatus = 200;
  const authLost: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/token") {
      tokenHits += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (tokenStatus !== 200) {
        res.writeHead(tokenStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "temporarily_unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: `access-${tokenHits}`, expires_in: 3600 }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ labels: [{ id: "INBOX", name: "INBOX" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const localPort = (server.address() as { port: number }).port;
  try {
    const concurrentProvider = new gmail.GmailApiProvider({
      connectionId: "gmail-coalesce",
      address: "owner@gmail.example",
      refreshToken: "rt-1",
      clientId: "cid",
      clientSecret: "csec",
      endpoints: {
        authorize: `http://127.0.0.1:${localPort}/auth`,
        token: `http://127.0.0.1:${localPort}/token`,
        userinfo: `http://127.0.0.1:${localPort}/userinfo`,
        api: `http://127.0.0.1:${localPort}/api`,
      },
      onAuthorizationLost: (msg) => authLost.push(msg),
    });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        (idx % 2 === 0
          ? concurrentProvider
          : new gmail.GmailApiProvider({
              connectionId: "gmail-coalesce",
              address: "owner@gmail.example",
              refreshToken: "rt-1",
              clientId: "cid",
              clientSecret: "csec",
              endpoints: {
                authorize: `http://127.0.0.1:${localPort}/auth`,
                token: `http://127.0.0.1:${localPort}/token`,
                userinfo: `http://127.0.0.1:${localPort}/userinfo`,
                api: `http://127.0.0.1:${localPort}/api`,
              },
              onAuthorizationLost: (msg) => authLost.push(msg),
            })
        ).listMailboxes(),
      ),
    );
    assert.equal(results.length, 12);
    assert.equal(tokenHits, 1);

    tokenStatus = 503;
    const transientProvider = new gmail.GmailApiProvider({
      connectionId: "gmail-503",
      address: "owner@gmail.example",
      refreshToken: "rt-2",
      clientId: "cid",
      clientSecret: "csec",
      endpoints: {
        authorize: `http://127.0.0.1:${localPort}/auth`,
        token: `http://127.0.0.1:${localPort}/token`,
        userinfo: `http://127.0.0.1:${localPort}/userinfo`,
        api: `http://127.0.0.1:${localPort}/api`,
      },
      onAuthorizationLost: (msg) => authLost.push(msg),
    });
    await assert.rejects(() => transientProvider.listMailboxes());
    assert.equal(authLost.length, 0);

    tokenStatus = 429;
    await assert.rejects(() => transientProvider.listMailboxes());
    assert.equal(authLost.length, 0);

    tokenStatus = 400;
    await assert.rejects(() => transientProvider.listMailboxes());
    assert.equal(authLost.length, 1);
  } finally {
    server.close();
  }
});

test("Gmail provider maps rawHtml, strips style/script in plainText, maps starred/conversationId, and tags oversized ClamAV scan", async () => {
  let attachmentFetchCount = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/token") {
      fakeJson(res, 200, { access_token: "tok", expires_in: 3600 });
      return;
    }
    if (url.pathname === "/api/users/me/messages") {
      fakeJson(res, 200, { messages: [{ id: "gm-html" }] });
      return;
    }
    if (url.pathname === "/api/users/me/messages/gm-html") {
      fakeJson(res, 200, {
        id: "gm-html",
        threadId: "thread-html-99",
        labelIds: ["INBOX", "STARRED"],
        internalDate: "1764489600000",
        payload: {
          mimeType: "multipart/mixed",
          headers: [
            { name: "Subject", value: "HTML Report" },
            { name: "From", value: "sender@gmail.example" },
            { name: "To", value: "owner@gmail.example" },
          ],
          parts: [
            {
              mimeType: "text/html",
              body: {
                data: Buffer.from(
                  "<style>body{color:red}</style><script>alert(1)</script><p>Visible body</p>",
                  "utf8",
                ).toString("base64url"),
              },
            },
            {
              mimeType: "text/html",
              filename: "attached.html",
              body: {
                data: Buffer.from("<p>Attachment html should not override body</p>", "utf8").toString("base64url"),
              },
            },
            {
              mimeType: "application/zip",
              filename: "big.zip",
              body: {
                size: 5_000_000,
                attachmentId: "att-big",
              },
            },
          ],
        },
      });
      return;
    }
    if (url.pathname === "/api/users/me/messages/gm-html/attachments/att-big") {
      attachmentFetchCount += 1;
      fakeJson(res, 200, { data: Buffer.from("x").toString("base64url") });
      return;
    }
    if (url.pathname === "/api/users/me/threads/thread-html-99") {
      fakeJson(res, 200, {
        messages: [
          {
            id: "gm-html",
            threadId: "thread-html-99",
            labelIds: ["INBOX", "STARRED"],
            internalDate: "1764489600000",
            payload: { headers: [{ name: "Subject", value: "HTML Report" }, { name: "From", value: "sender@gmail.example" }] },
          },
        ],
      });
      return;
    }
    fakeJson(res, 404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const localPort = (server.address() as { port: number }).port;
  const prevClamHost = process.env.CLAMAV_HOST;
  const prevClamPort = process.env.CLAMAV_PORT;
  process.env.CLAMAV_HOST = "127.0.0.1";
  process.env.CLAMAV_PORT = "3310";
  try {
    const provider = new GmailApiProvider({
      connectionId: "gmail-html",
      address: "owner@gmail.example",
      refreshToken: "rt-html",
      clientId: "cid",
      clientSecret: "csec",
      endpoints: {
        authorize: `http://127.0.0.1:${localPort}/auth`,
        token: `http://127.0.0.1:${localPort}/token`,
        userinfo: `http://127.0.0.1:${localPort}/userinfo`,
        api: `http://127.0.0.1:${localPort}/api`,
      },
    });
    const inboxId = `gmail-html-${Buffer.from("INBOX").toString("base64url")}`;
    const msgId = `gmail-html-msg-${Buffer.from("gm-html").toString("base64url")}`;

    const searchHits = await provider.search("Visible", inboxId, { includeBody: true });
    assert.equal(searchHits.length, 1);
    assert.equal(searchHits[0]?.starred, true);
    assert.equal(searchHits[0]?.conversationId, "thread-html-99");

    const missCss = await provider.search("color:red", inboxId, { includeBody: true });
    assert.equal(missCss.length, 0);

    const readMsg = await provider.read(msgId, inboxId);
    assert.ok(readMsg);
    assert.equal(readMsg.starred, true);
    assert.equal(readMsg.conversationId, "thread-html-99");
    assert.equal(readMsg.text, "Visible body");
    assert.match(String(readMsg.rawHtml), /Visible body/);
    assert.equal(String(readMsg.rawHtml).includes("Attachment html"), false);
    assert.equal(attachmentFetchCount, 0);
    const zipAtt = readMsg.attachments?.find((a) => a.name === "big.zip");
    assert.deepEqual(zipAtt?.scan, {
      status: "unavailable",
      engine: "clamav",
      signature: "too_large",
    });

    const thread = await provider.listThread(msgId, inboxId);
    assert.equal(thread[0]?.starred, true);
    assert.equal(thread[0]?.conversationId, "thread-html-99");
  } finally {
    if (prevClamHost === undefined) delete process.env.CLAMAV_HOST;
    else process.env.CLAMAV_HOST = prevClamHost;
    if (prevClamPort === undefined) delete process.env.CLAMAV_PORT;
    else process.env.CLAMAV_PORT = prevClamPort;
    server.close();
  }
});

after(() => {
  gmail.setGmailEndpointsOverride(null);
  fake.close();
  rmSync(directory, { recursive: true, force: true });
});
