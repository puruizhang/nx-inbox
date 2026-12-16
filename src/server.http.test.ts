import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import { createServer as createTcpServer } from "node:net";
import { request, type Server } from "node:http";
import Database from "better-sqlite3";
import {
  ImapSmtpProvider,
  ProviderRegistry,
  type Mailbox,
  type OutgoingMail,
  type Provider,
  type SmtpTransportFactory,
} from "./providers.js";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-http-"));
process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
process.env.NX_INBOX_AUDIT_PATH = join(directory, "audit.sqlite");
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_CREDENTIALS_KEY = "0".repeat(64);
process.env.NX_INBOX_API_TOKEN = "reader-secret-token";
process.env.NX_INBOX_SEND_TOKEN = "send-secret-token";
delete process.env.NX_INBOX_SEND_DRY_RUN;

const { createApp, sanitizeAuditMetadata } = await import("./server.js");
const accounts = await import("./accounts.js");
await accounts.initializeAccounts();

const USER_MAILBOX_SUFFIX = Buffer.from("INBOX").toString("base64url");
const USER_MAILBOX_ID = `a-one-${USER_MAILBOX_SUFFIX}`;
const REAL_SEND_MAILBOX_ID = `a-two-${USER_MAILBOX_SUFFIX}`;
const INVALID_SENDER_MAILBOX_ID = `a-three-${USER_MAILBOX_SUFFIX}`;

const smtpMailLog: Array<{ connection: string; mail: OutgoingMail }> = [];
const fakeSmtpFactory: SmtpTransportFactory = (connection) => {
  const connectionKey = `${connection.host}:${connection.port}`;
  return async (mail) => {
    smtpMailLog.push({ connection: connectionKey, mail });
    return { providerMessageId: `smtp-${connectionKey}-${smtpMailLog.length}` };
  };
};
function smtpCalls(connectionKey?: string): number {
  return connectionKey
    ? smtpMailLog.filter((entry) => entry.connection === connectionKey).length
    : smtpMailLog.length;
}
const SMTP_A = "smtp-a.example.test:465";
const SMTP_A3 = "smtp-a3.example.test:465";
const SMTP_B = "smtp-b.example.test:465";
const REAL_SEND_MAILBOX_B = `b-two-${USER_MAILBOX_SUFFIX}`;

const originalListMailboxes = ImapSmtpProvider.prototype.listMailboxes;
type PatchableProvider = {
  suppliedConfig?: { idPrefix?: string; address?: string };
};
const patchable = ImapSmtpProvider.prototype as unknown as {
  listMailboxes: (this: unknown) => Promise<Mailbox[]>;
};
patchable.listMailboxes = async function (this: unknown): Promise<Mailbox[]> {
  const config = (this as PatchableProvider).suppliedConfig;
  if (!config) return [];
  return [
    {
      id: `${config.idPrefix ?? "imap"}-${USER_MAILBOX_SUFFIX}`,
      displayName: config.address ?? "",
      address: config.address ?? "",
      provider: "imap",
      status: "connected",
    },
  ];
};

const organizeWrites = {
  flagsAdd: [] as Array<{ uid: string; flags: string[] }>,
  move: [] as Array<{ uid: string; destination: string }>,
};
let organizeFolders = ["INBOX", "Archive", "Junk"];
(patchable as unknown as { createClient: () => unknown }).createClient = function () {
  return {
    usable: true,
    connect: async () => {},
    logout: async () => {},
    list: async () => organizeFolders.map((path) => ({ path })),
    getMailboxLock: async () => ({ release() {} }),
    messageFlagsAdd: async (uid: string, flags: string[]) => {
      organizeWrites.flagsAdd.push({ uid, flags });
      return true;
    },
    messageMove: async (uid: string, destination: string) => {
      organizeWrites.move.push({ uid, destination });
      return true;
    },
  };
};

const credentialKey = Buffer.alloc(32, 0);
function encryptForTest(value: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", credentialKey, nonce);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

function seed(): void {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const insertUser = db.prepare(
    "INSERT INTO users (id,email,password_hash,verified,created_at,role) VALUES (?,?,?,?,?,?)",
  );
  insertUser.run("user-a", "a@example.invalid", "", 1, "", "admin");
  insertUser.run("user-b", "b@example.invalid", "", 1, "", "member");
  const insertSession = db.prepare(
    "INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)",
  );
  insertSession.run(tokenHash("session-a"), "user-a", Date.now() + 60000);
  insertSession.run(tokenHash("session-b"), "user-b", Date.now() + 60000);
  const insertToken = db.prepare(
    "INSERT INTO user_api_tokens (token_hash,user_id,secret,created_at) VALUES (?,?,?,?)",
  );
  insertToken.run(tokenHash("personal-a"), "user-a", encryptForTest("personal-a"), "");
  insertToken.run(tokenHash("personal-b"), "user-b", encryptForTest("personal-b"), "");
  db.prepare(
    "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,smtp_host,smtp_port,smtp_username) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).run("a-one", "user-a", "a@example.invalid", "imap.example.invalid", 993, "a@example.invalid", encryptForTest("test-only-password"), "", null, null, null);
  db.prepare(
    "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,smtp_host,smtp_port,smtp_username) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).run("a-two", "user-a", "a@example.test", "imap2.example.test", 993, "a@example.test", encryptForTest("test-only-password"), "", "smtp-a.example.test", 465, "a@example.test");
  db.prepare(
    "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,smtp_host,smtp_port,smtp_username) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).run("a-three", "user-a", "a3@example.invalid", "imap3.example.test", 993, "a3@example.invalid", encryptForTest("test-only-password"), "", "smtp-a3.example.test", 465, "a3@example.invalid");
  db.prepare(
    "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,smtp_host,smtp_port,smtp_username) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).run("b-two", "user-b", "b@example.test", "imapb.example.test", 993, "b@example.test", encryptForTest("test-only-password"), "", "smtp-b.example.test", 465, "b@example.test");
  db.close();
}
seed();

type Response = { status: number; body: any };

async function call(
  server: Server,
  init: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<Response> {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server not listening");
  const response = await fetch(`http://127.0.0.1:${address.port}${init.path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

async function mcp(
  server: Server,
  bearer: string | null,
  method: string,
  params?: Record<string, unknown>,
): Promise<Response> {
  return call(server, {
    method: "POST",
    path: "/mcp",
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    body: { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) },
  });
}

async function listen(app: Server): Promise<void> {
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
}

const runningApps: Server[] = [];

async function startApp(deps: Parameters<typeof createApp>[0] = {}): Promise<Server> {
  const app = await createApp({
    smtpTransportFactory: fakeSmtpFactory,
    ...deps,
  });
  runningApps.push(app);
  await listen(app);
  return app;
}

after(() => {
  for (const app of runningApps) app.close();
});

const sessionA = { cookie: "nx_inbox_session=session-a" };
const sessionB = { cookie: "nx_inbox_session=session-b" };
const readerAuth = { authorization: "Bearer reader-secret-token" };
const sendAuth = { authorization: "Bearer send-secret-token" };
const personalA = { authorization: "Bearer personal-a" };

function prepareBody(mailboxId: string, overrides: Record<string, unknown> = {}) {
  return {
    mailboxId,
    to: ["alice@example.invalid"],
    cc: [],
    bcc: [],
    subject: "季度汇报草稿",
    text: "请查收季度汇报正文",
    idempotency_key: "",
    ...overrides,
  };
}

test("REST and MCP read preserve attachment scan verdicts and threat signatures", async () => {
  const scans = [
    { status: "infected", engine: "clamav", signature: "Eicar-Test-Signature" },
    { status: "clean", engine: "clamav" },
    { status: "unavailable", engine: "clamav", signature: "too_large" },
  ] as const;
  const provider: Provider = {
    kind: "imap",
    matchesMailbox: (id) => id === "scan-box",
    async listMailboxes() { return []; },
    async search() { return []; },
    async read() {
      return {
        id: "scan-message", mailboxId: "scan-box", subject: "scan", from: "sender@example.test",
        to: ["recipient@example.test"], receivedAt: "2026-01-01", labels: [], text: "attachments",
        attachments: [
          ...scans.map((scan, index) => ({ name: `file-${index}`, contentType: "application/octet-stream", size: 10, scan })),
          { name: "unscanned", contentType: "text/plain", size: 10 },
        ],
      };
    },
    async organize() {},
  };
  const app = await startApp({ providers: new ProviderRegistry([], false, false, [provider]), auditSink: null });
  try {
    const rest = await call(app, { path: "/api/mail/messages/scan-message?mailboxId=scan-box", headers: readerAuth });
    assert.equal(rest.status, 200);
    const rpc = await mcp(app, "reader-secret-token", "tools/call", { name: "read", arguments: { messageId: "scan-message", mailboxId: "scan-box" } });
    assert.equal(rpc.status, 200);
    const messages = [rest.body.message, JSON.parse(rpc.body.result.content[0].text).message];
    for (const message of messages) {
      assert.deepEqual(message.attachments.slice(0, 3).map((attachment: { scan: unknown }) => attachment.scan), scans);
      assert.equal("scan" in message.attachments[3], false);
      assert.equal(message.attachments[0].downloadable, true);
    }
  } finally { app.close(); }
});

test("health endpoint keeps reporting the service name", async () => {
  const app = await startApp();
  const response = await call(app, { path: "/health" });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.service, "nx-inbox");
  app.close();
});

test("static files reject traversal and malformed paths, and directory routes use the SPA index", async () => {
  const app = await startApp();
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("server not listening");
  const base = `http://127.0.0.1:${address.port}`;

  const traversal = await fetch(`${base}/..%2f..%2fpackage.json`);
  assert.equal(traversal.status, 400);
  assert.equal((await traversal.json()).error, "invalid_path");

  const directoryRoute = await fetch(`${base}/assets`);
  assert.equal(directoryRoute.status, 200);
  assert.match(directoryRoute.headers.get("content-type") ?? "", /text\/html/);
  assert.match(await directoryRoute.text(), /<div id="app"><\/div>/);

  const malformed = await fetch(`${base}/%ZZ`);
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error, "invalid_request");

  const staleAsset = await fetch(`${base}/assets/stale-missing-chunk.js`);
  assert.equal(staleAsset.status, 404);

  const guideImage = await fetch(`${base}/guide/02-inbox.png`);
  assert.equal(guideImage.status, 200);
  assert.equal(guideImage.headers.get("content-type"), "image/png");
  app.close();
});

test("invalid URL request targets return 400 without unhandled error logging", async (t) => {
  const app = await startApp();
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("server not listening");
  const errors = t.mock.method(console, "error", () => {});
  try {
    for (const path of ["//[", "http://[", "//%", "///"]) {
      const response = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        const req = request({ hostname: "127.0.0.1", port: address.port, path }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { body += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, body }));
          res.on("error", reject);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(response.status, 400, path);
      assert.deepEqual(JSON.parse(response.body), { ok: false, error: "invalid_request" });
    }
    assert.equal(errors.mock.callCount(), 0);
    assert.equal((await call(app, { path: "/health" })).status, 200);
  } finally { app.close(); }
});

test("malformed cookies are skipped and unexpected REST failures return 500 without stopping the server", async () => {
  const app = await startApp();
  const cookie = await call(app, {
    path: "/api/auth/status",
    headers: { cookie: "a=%E0%A4%A" },
  });
  assert.equal(cookie.status, 200);
  assert.equal(cookie.body.authenticated, false);

  const faultyProviders = new ProviderRegistry();
  (faultyProviders as unknown as {
    listMailboxes: () => Promise<unknown>;
  }).listMailboxes = async () => {
    throw new Error("simulated provider failure");
  };
  const failingApp = await startApp({ providers: faultyProviders });
  const failed = await call(failingApp, {
    path: "/api/mail/mailboxes",
    headers: readerAuth,
  });
  assert.equal(failed.status, 500);
  assert.equal(failed.body.error, "internal_error");
  assert.equal((await call(failingApp, { path: "/health" })).status, 200);
  app.close();
  failingApp.close();
});

test("a disconnected connection does not block a healthy mailbox draft and send", async () => {
  const mailbox: Mailbox = {
    id: `healthy-connection-${Buffer.from("INBOX").toString("base64url")}`,
    displayName: "INBOX",
    address: "healthy@example.test",
    provider: "imap",
    status: "connected",
    connectionId: "healthy-connection",
    folderRole: "inbox",
  };
  let sent = 0;
  const healthy: Provider = {
    kind: "imap",
    matchesMailbox: (id) => id.startsWith("healthy-connection-"),
    async listMailboxes() { return [mailbox]; },
    async search() { return []; },
    async read() { return null; },
    async organize() {},
    sendTarget() { return { kind: "ready", from: mailbox.address, transport: "smtp" }; },
    sendTransport() {
      return async () => {
        sent += 1;
        return { providerMessageId: "healthy-provider-message" };
      };
    },
  };
  const disconnected: Provider = {
    kind: "gmail",
    matchesMailbox: (id) => id.startsWith("offline-connection-"),
    async listMailboxes() { throw new Error("offline connection"); },
    async search() { return []; },
    async read() { return null; },
    async organize() {},
  };
  const providers = new ProviderRegistry([], false, false, [healthy, disconnected]);
  const app = await startApp({ providers });
  const originalDryRun = process.env.NX_INBOX_SEND_DRY_RUN;
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const listed = await call(app, { path: "/api/mail/mailboxes", headers: readerAuth });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.mailboxes.map((item: Mailbox) => item.id), [mailbox.id]);

    const created = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: prepareBody(mailbox.id, { idempotency_key: `healthy-offline-${Date.now()}` }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const viewed = await call(app, { path: `/api/mail/drafts/${created.body.draftId}`, headers: sendAuth });
    assert.equal(viewed.status, 200, JSON.stringify(viewed.body));
    assert.equal(viewed.body.draft.from, mailbox.address);

    const result = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${created.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.sent, true);
    assert.equal(sent, 1);
  } finally {
    if (originalDryRun === undefined) delete process.env.NX_INBOX_SEND_DRY_RUN;
    else process.env.NX_INBOX_SEND_DRY_RUN = originalDryRun;
    app.close();
  }
});

test("dev-token is unauthorized when no environment bearer token is configured", async () => {
  const apiToken = process.env.NX_INBOX_API_TOKEN;
  const sendToken = process.env.NX_INBOX_SEND_TOKEN;
  delete process.env.NX_INBOX_API_TOKEN;
  delete process.env.NX_INBOX_SEND_TOKEN;
  const app = await startApp();
  try {
    const response = await mcp(app, "dev-token", "tools/list");
    assert.equal(response.status, 401);
  } finally {
    if (apiToken === undefined) delete process.env.NX_INBOX_API_TOKEN;
    else process.env.NX_INBOX_API_TOKEN = apiToken;
    if (sendToken === undefined) delete process.env.NX_INBOX_SEND_TOKEN;
    else process.env.NX_INBOX_SEND_TOKEN = sendToken;
    app.close();
  }
});

test("a session owner can prepare, read, reject and confirm-send only through the REST route", async () => {
  const app = await startApp();
  const created = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sessionA,
    body: prepareBody(USER_MAILBOX_ID, { idempotency_key: "session-op-1" }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, "prepared");
  const draftId = created.body.draftId;

  const read = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
  assert.equal(read.status, 200);
  assert.equal(read.body.draft.subject, "季度汇报草稿");
  assert.equal(read.body.draft.text, "请查收季度汇报正文");
  assert.equal(read.body.draft.status, "prepared");
  assert.equal(read.body.draft.to[0], "alice@example.invalid");

  const otherRead = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionB });
  assert.equal(otherRead.status, 404);
  const otherReject = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draftId}/reject`,
    headers: sessionB,
    body: {},
  });
  assert.equal(otherReject.status, 404);
  const otherSend = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draftId}/send`,
    headers: sessionB,
    body: { confirmed: true },
  });
  assert.equal(otherSend.status, 404);

  for (const confirmed of [undefined, false, "true"]) {
    const rejected = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed },
    });
    assert.equal(rejected.status, 400);
  }
  const stillPrepared = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
  assert.equal(stillPrepared.body.draft.status, "prepared");

  const confirmed = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draftId}/send`,
    headers: sessionA,
    body: { confirmed: true },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.sent, false);
  assert.equal(confirmed.body.dryRun, true);
  assert.equal(confirmed.body.status, "prepared");
  const afterSend = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
  assert.equal(afterSend.body.draft.status, "prepared");

  const rejected = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draftId}/reject`,
    headers: sessionA,
    body: {},
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, "rejected");
  const resend = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draftId}/send`,
    headers: sessionA,
    body: { confirmed: true },
  });
  assert.equal(resend.status, 400);
  const sendsBeforeReject = smtpCalls();
  assert.equal(sendsBeforeReject, 0);
  const afterReject = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
  assert.equal(afterReject.body.draft.status, "rejected");
  app.close();
});

test("personal access tokens may prepare and read their own drafts but never send", async () => {
  const app = await startApp();
  const created = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: personalA,
    body: prepareBody(USER_MAILBOX_ID, { idempotency_key: "personal-op-1" }),
  });
  assert.equal(created.status, 201);
  const draftId = created.body.draftId;

  const listed = await mcp(app, "personal-a", "tools/list");
  assert.equal(listed.status, 200);
  const names = listed.body.result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(names.includes("prepare_draft"));
  assert.equal(names.includes("send"), false);

  const fetched = await mcp(app, "personal-a", "tools/call", {
    name: "get_draft",
    arguments: { draftId },
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.result.structuredContent.draft.id, draftId);

  const restSend = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draftId}/send`,
    headers: personalA,
    body: { confirmed: true },
  });
  assert.equal(restSend.status, 403);
  assert.equal(restSend.body.error, "missing_scope");

  const mcpSend = await mcp(app, "personal-a", "tools/call", {
    name: "send",
    arguments: { draftId, confirmed: true },
  });
  assert.equal(mcpSend.status, 200);
  assert.match(mcpSend.body.error.message, /missing scope: send/);
  const sendsBefore = smtpCalls();
  assert.equal(sendsBefore, 0);
  app.close();
});

test("tools/list exposes send only to callers with the send scope", async () => {
  const app = await startApp();
  const readerTools = await mcp(app, "reader-secret-token", "tools/list");
  assert.equal(
    readerTools.body.result.tools.some((tool: { name: string }) => tool.name === "send"),
    false,
  );
  const sendTools = await mcp(app, "send-secret-token", "tools/list");
  assert.equal(
    sendTools.body.result.tools.some((tool: { name: string }) => tool.name === "send"),
    true,
  );
  app.close();
});

test("the reader service token only touches drafts it created itself", async () => {
  const app = await startApp();
  const created = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: { ...readerAuth, "idempotency-key": "reader-op-1" },
    body: prepareBody("gmail-primary"),
  });
  assert.equal(created.status, 201);
  const draftId = created.body.draftId;

  const replay = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: { ...readerAuth, "idempotency-key": "reader-op-1" },
    body: prepareBody("gmail-primary"),
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.draftId, draftId);

  const conflict = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: { ...readerAuth, "idempotency-key": "reader-op-1" },
    body: prepareBody("gmail-primary", { subject: "换了主题" }),
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, "idempotency_conflict");

  const otherUserSameKey = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: { ...sendAuth, "idempotency-key": "reader-op-1" },
    body: prepareBody("gmail-primary"),
  });
  assert.equal(otherUserSameKey.status, 201);
  assert.notEqual(otherUserSameKey.body.draftId, draftId);

  const read = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: readerAuth });
  assert.equal(read.status, 200);
  assert.equal(read.body.draft.id, draftId);

  const foreignRead = await call(app, {
    path: `/api/mail/drafts/${otherUserSameKey.body.draftId}`,
    headers: readerAuth,
  });
  assert.equal(foreignRead.status, 404);

  const send = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draftId}/send`,
    headers: readerAuth,
    body: { confirmed: true },
  });
  assert.equal(send.status, 403);
  app.close();
});

test("the send service token can only send drafts it owns", async () => {
  const app = await startApp();
  const own = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sendAuth,
    body: prepareBody("gmail-primary", { idempotency_key: "send-op-1" }),
  });
  assert.equal(own.status, 201);
  const sent = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${own.body.draftId}/send`,
    headers: sendAuth,
    body: { confirmed: true },
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.dryRun, true);

  const sessionDraft = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sessionA,
    body: prepareBody(USER_MAILBOX_ID, { idempotency_key: "send-op-foreign" }),
  });
  const foreign = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${sessionDraft.body.draftId}/send`,
    headers: sendAuth,
    body: { confirmed: true },
  });
  assert.equal(foreign.status, 404);
  app.close();
});

test("a session ignores a bearer send token pasted alongside it", async () => {
  const app = await startApp();
  const sessionDraft = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sessionA,
    body: prepareBody(USER_MAILBOX_ID, { idempotency_key: "session-priority-1" }),
  });
  const other = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${sessionDraft.body.draftId}/send`,
    headers: { ...sessionB, authorization: "Bearer send-secret-token" },
    body: { confirmed: true },
  });
  assert.equal(other.status, 404);

  const own = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${sessionDraft.body.draftId}/send`,
    headers: { ...sessionA, authorization: "Bearer send-secret-token" },
    body: { confirmed: true },
  });
  assert.equal(own.status, 200);
  assert.equal(own.body.dryRun, true);
  app.close();
});

test("with dry-run off, stub mailboxes are rejected as stub_mailbox and never report success", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const app = await startApp();
    const draft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: prepareBody("gmail-primary", { idempotency_key: "stub-gmail-1" }),
    });
    const response = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draft.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "stub_mailbox");
    assert.equal(JSON.stringify(response.body).includes("stub-sent-"), false);

    const outlook = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sendAuth,
      body: prepareBody("outlook-primary", { idempotency_key: "stub-outlook-1" }),
    });
    const outlookSend = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${outlook.body.draftId}/send`,
      headers: sendAuth,
      body: { confirmed: true },
    });
    assert.equal(outlookSend.status, 400);
    assert.equal(outlookSend.body.error, "stub_mailbox");

    assert.equal(smtpCalls(), 0);

    const snapshot = await call(app, {
      path: `/api/mail/drafts/${draft.body.draftId}`,
      headers: sendAuth,
    });
    assert.equal(snapshot.body.draft.status, "prepared");
    app.close();
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
});

test("with dry-run off, a connection without SMTP host is refused before any transport call", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const app = await startApp();
    const draft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(USER_MAILBOX_ID, { idempotency_key: "smtp-missing-1" }),
    });
    const response = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draft.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "smtp_not_configured");
    assert.equal(smtpCalls(), 0);
    const snapshot = await call(app, {
      path: `/api/mail/drafts/${draft.body.draftId}`,
      headers: sessionA,
    });
    assert.equal(snapshot.body.draft.status, "prepared");
    app.close();
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
});

test("with dry-run off, a confirmed draft is submitted exactly once and never resubmitted", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const app = await startApp();
    const baselineA = smtpCalls(SMTP_A);
    const draft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "real-send-1" }),
    });
    assert.equal(draft.status, 201);
    const draftId = draft.body.draftId;

    const sent = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.sent, true);
    assert.match(String(sent.body.providerMessageId), /^smtp-/);
    const providerMessageId = sent.body.providerMessageId;

    assert.equal(smtpCalls(SMTP_A) - baselineA, 1);
    const mail = smtpMailLog.at(-1)!.mail;
    assert.equal(mail.from, "a@example.test");
    assert.deepEqual(mail.to, ["alice@example.invalid"]);
    assert.equal(mail.subject, "季度汇报草稿");
    assert.equal(mail.text, "请查收季度汇报正文");

    const after = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
    assert.equal(after.status, 200);
    assert.equal(after.body.draft.status, "sent");
    assert.equal(after.body.draft.text, "");
    assert.equal(after.body.draft.subject, "");
    assert.deepEqual(after.body.draft.to, ["alice@example.invalid"]);

    const repeat = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.body.sent, true);
    assert.equal(repeat.body.providerMessageId, providerMessageId);
    assert.equal(smtpCalls(SMTP_A) - baselineA, 1);

    const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
    const submitted = db
      .prepare("SELECT metadata FROM audit WHERE action='send_submitted'")
      .all() as Array<{ metadata: string }>;
    db.close();
    const mine = submitted.filter(
      (row) => (JSON.parse(row.metadata) as { draftId?: string }).draftId === draftId,
    );
    assert.equal(mine.length, 1);
    app.close();
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
});

test("concurrent confirmations submit exactly once", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  let app: Server | undefined;
  try {
    app = await startApp();
    const baselineA = smtpCalls(SMTP_A);
    const draft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "concurrent-1", subject: "并发确认" }),
    });
    const draftId = draft.body.draftId;
    const [first, second] = await Promise.all([
      call(app, {
        method: "POST",
        path: `/api/mail/drafts/${draftId}/send`,
        headers: sessionA,
        body: { confirmed: true },
      }),
      call(app, {
        method: "POST",
        path: `/api/mail/drafts/${draftId}/send`,
        headers: sessionA,
        body: { confirmed: true },
      }),
    ]);
    assert.equal(smtpCalls(SMTP_A) - baselineA, 1);
    assert.equal(first.status === 200 || first.status === 409, true);
    assert.equal(second.status === 200 || second.status === 409, true);
    if (first.status === 200 && second.status === 200) {
      assert.equal(first.body.providerMessageId, second.body.providerMessageId);
    } else {
      const conflict = first.status === 409 ? first : second;
      assert.equal(conflict.body.error, "send_in_progress");
    }
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    app?.close();
  }
});

test("a definite pre-connect transport failure restores prepared state and a later confirmation can succeed", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    let failing = true;
    const app = await startApp({
      smtpTransportFactory: () => async () => {
        if (failing) throw Object.assign(new Error("smtp down"), { code: "ECONNREFUSED" });
        return { providerMessageId: "smtp-retry-ok" };
      },
    });
    const draft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "retry-1", subject: "传输失败重试" }),
    });
    const draftId = draft.body.draftId;
    const failed = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(failed.status, 400);
    assert.equal(failed.body.error, "send_failed");
    const restored = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
    assert.equal(restored.body.draft.status, "prepared");
    assert.equal(restored.body.draft.text, "请查收季度汇报正文");

    failing = false;
    const retried = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.providerMessageId, "smtp-retry-ok");
    app.close();
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
});

test("an ambiguous transport failure locks draft as send_unknown (409) across restart and never resends", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  let transportCalls = 0;
  try {
    const app = await startApp({
      smtpTransportFactory: () => async () => {
        transportCalls += 1;
        throw Object.assign(new Error("socket timed out after DATA"), { code: "ETIMEDOUT" });
      },
    });
    const draft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "unknown-http-1", subject: "未知结果防重" }),
    });
    const draftId = draft.body.draftId;
    const first = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(first.status, 409);
    assert.equal(first.body.error, "send_outcome_unknown");
    assert.equal(transportCalls, 1);

    const detail = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
    assert.equal(detail.body.draft.status, "send_unknown");
    app.close();

    const restarted = await startApp({
      smtpTransportFactory: () => async () => {
        transportCalls += 1;
        return { providerMessageId: "must-not-resend" };
      },
    });
    const retry = await call(restarted, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(retry.status, 409);
    assert.equal(retry.body.error, "send_outcome_unknown");
    assert.equal(transportCalls, 1);
    restarted.close();
  } finally {
    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    db.prepare("DELETE FROM drafts WHERE owner='user-a' AND idempotency_key='unknown-http-1'").run();
    db.close();
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
});

test("a draft left in sending state returns 409 and never transmits again", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const app = await startApp();
    const baselineA = smtpCalls(SMTP_A);
    const draft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "stuck-1", subject: "停留提交中" }),
    });
    const draftId = draft.body.draftId;
    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    db.prepare("UPDATE drafts SET status='sending' WHERE id=?").run(draftId);
    db.close();

    const response = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(response.status, 409);
    assert.equal(response.body.error, "send_in_progress");
    assert.equal(smtpCalls(SMTP_A) - baselineA, 0);
    app.close();
  } finally {
    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    db.prepare("DELETE FROM drafts WHERE owner='user-a' AND idempotency_key='stuck-1'").run();
    db.close();
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
});

test("the hourly quota counts real submissions per owner over a rolling hour", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  process.env.NX_INBOX_SEND_HOURLY_LIMIT = "2";
  try {
    const app = await startApp();
    const baselineA = smtpCalls(SMTP_B);
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const draft = await call(app, {
        method: "POST",
        path: "/api/mail/drafts",
        headers: sessionB,
        body: prepareBody(REAL_SEND_MAILBOX_B, {
          idempotency_key: `quota-${index}`,
          subject: `配额测试 ${index}`,
        }),
      });
      assert.equal(draft.status, 201);
      ids.push(draft.body.draftId);
    }
    const first = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${ids[0]}/send`,
      headers: sessionB,
      body: { confirmed: true },
    });
    assert.equal(first.status, 200);
    const second = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${ids[1]}/send`,
      headers: sessionB,
      body: { confirmed: true },
    });
    assert.equal(second.status, 200);
    const third = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${ids[2]}/send`,
      headers: sessionB,
      body: { confirmed: true },
    });
    assert.equal(third.status, 429);
    assert.equal(third.body.error, "quota_exceeded");
    assert.equal(smtpCalls(SMTP_B) - baselineA, 2);

    const stillPrepared = await call(app, { path: `/api/mail/drafts/${ids[2]}`, headers: sessionB });
    assert.equal(stillPrepared.body.draft.status, "prepared");
    const repeat = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${ids[0]}/send`,
      headers: sessionB,
      body: { confirmed: true },
    });
    assert.equal(repeat.status, 200);
    assert.equal(smtpCalls(SMTP_B) - baselineA, 2);

    const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
    const quotaRejects = db
      .prepare("SELECT metadata FROM audit WHERE action='send_rejected'")
      .all() as Array<{ metadata: string }>;
    db.close();
    assert.equal(
      quotaRejects.some(
        (row) => (JSON.parse(row.metadata) as { reason?: string }).reason === "quota",
      ),
      true,
    );
    app.close();
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    delete process.env.NX_INBOX_SEND_HOURLY_LIMIT;
  }
});

test("submissions older than the rolling window free up quota", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  process.env.NX_INBOX_SEND_HOURLY_LIMIT = "1";
  try {
    let clock = new Date("2030-01-01T00:00:00.000Z");
    const app = await startApp({ now: () => clock });
    const baselineA = smtpCalls(SMTP_A);
    const first = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "window-1" }),
    });
    const second = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "window-2", subject: "窗口测试第二封" }),
    });
    const sent = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${first.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(sent.status, 200);
    const blocked = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${second.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(blocked.status, 429);

    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    db.prepare("UPDATE drafts SET sent_at=? WHERE id=?").run(
      new Date(clock.getTime() - 61 * 60 * 1000).toISOString(),
      first.body.draftId,
    );
    db.close();
    const allowed = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${second.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(allowed.status, 200);
    assert.equal(smtpCalls(SMTP_A) - baselineA, 2);
    app.close();
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    delete process.env.NX_INBOX_SEND_HOURLY_LIMIT;
  }
});

test("the sender must match the connection identity and .invalid addresses never transmit", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const app = await startApp();
    const baselineA3 = smtpCalls(SMTP_A3);
    const draft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(INVALID_SENDER_MAILBOX_ID, { idempotency_key: "from-1" }),
    });
    const response = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draft.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "from_mismatch");
    assert.equal(smtpCalls(SMTP_A3) - baselineA3, 0);
    const snapshot = await call(app, {
      path: `/api/mail/drafts/${draft.body.draftId}`,
      headers: sessionA,
    });
    assert.equal(snapshot.body.draft.status, "prepared");
    app.close();
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
});

test("dry-run keeps the transport out of the loop entirely and does not consume quota", async () => {
  const app = await startApp();
  const sendsBefore = smtpCalls();
  const draft = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sendAuth,
    body: prepareBody("gmail-primary", { idempotency_key: "dryrun-count-1" }),
  });
  const response = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draft.body.draftId}/send`,
    headers: sendAuth,
    body: { confirmed: true },
  });
  assert.equal(response.status, 200);
  assert.equal(smtpCalls(), sendsBefore);
  app.close();
});

test("an unconfigured draft store makes prepare, reject and send return 503 durable_store_unavailable", async () => {
  const app = await startApp({ draftStore: null });
  const prepare = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: readerAuth,
    body: prepareBody("gmail-primary"),
  });
  assert.equal(prepare.status, 503);
  assert.equal(prepare.body.error, "durable_store_unavailable");
  const reject = await call(app, {
    method: "POST",
    path: "/api/mail/drafts/draft_x/reject",
    headers: readerAuth,
    body: {},
  });
  assert.equal(reject.status, 503);
  const send = await call(app, {
    method: "POST",
    path: "/api/mail/drafts/draft_x/send",
    headers: sendAuth,
    body: { confirmed: true },
  });
  assert.equal(send.status, 503);
  const list = await call(app, { path: "/api/mail/drafts", headers: readerAuth });
  assert.equal(list.status, 503);
  assert.equal(list.body.error, "durable_store_unavailable");
  app.close();
});

test("expired drafts read back as expired and purge ciphertext a day later", async () => {
  let clock = new Date("2026-11-30T09:00:00.000Z");
  const app = await startApp({ now: () => clock });
  const draft = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: readerAuth,
    body: prepareBody("gmail-primary", { idempotency_key: "clock-op-1" }),
  });
  assert.equal(draft.status, 201);
  const draftId = draft.body.draftId;
  const before = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: readerAuth });
  assert.equal(before.body.draft.status, "prepared");

  clock = new Date(Date.parse(before.body.draft.expiresAt) + 1000);
  const expired = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: readerAuth });
  assert.equal(expired.status, 200);
  assert.equal(expired.body.draft.status, "expired");
  assert.equal(expired.body.draft.subject, "季度汇报草稿");

  clock = new Date(clock.getTime() + 24 * 60 * 60 * 1000 + 1000);
  const purged = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: readerAuth });
  assert.equal(purged.status, 200);
  assert.equal(purged.body.draft.status, "expired");
  assert.equal(purged.body.draft.subject, "");
  assert.equal(purged.body.draft.text, "");
  app.close();
});

test("business audit records use the fixed action names and only allowlisted metadata", async () => {
  const app = await startApp();
  await mcp(app, "reader-secret-token", "tools/call", {
    name: "read",
    arguments: { messageId: "gmail-message-001", mailboxId: "gmail-primary" },
  });
  const prepared = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: readerAuth,
    body: prepareBody("gmail-primary", { idempotency_key: "audit-op-1" }),
  });
  const draftId = prepared.body.draftId;
  await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draftId}/reject`,
    headers: readerAuth,
    body: {},
  });

  const sessionDraft = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sessionA,
    body: prepareBody(USER_MAILBOX_ID, { idempotency_key: "audit-foreign-1" }),
  });
  assert.equal(sessionDraft.status, 201);
  const foreignSend = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${sessionDraft.body.draftId}/send`,
    headers: sessionB,
    body: { confirmed: true },
  });
  assert.equal(foreignSend.status, 404);

  const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
  const rows = db
    .prepare("SELECT action, actor, metadata FROM audit ORDER BY id")
    .all() as Array<{ action: string; actor: string; metadata: string }>;
  db.close();
  const byAction = (action: string) => rows.filter((row) => row.action === action);

  const reads = byAction("message_read");
  assert.equal(reads.length, 1);
  assert.deepEqual(JSON.parse(reads[0].metadata), {
    messageId: "gmail-message-001",
    mailboxId: "gmail-primary",
  });

  const preparations = byAction("draft_prepared");
  const preparedRow = preparations.find(
    (row) => (JSON.parse(row.metadata) as { draftId?: string }).draftId === draftId,
  );
  assert.ok(preparedRow, "draft_prepared audit row missing");
  const preparedMeta = JSON.parse(preparedRow.metadata);
  assert.deepEqual(Object.keys(preparedMeta).sort(), ["draftId", "mailboxId", "to"]);
  assert.equal(preparedMeta.mailboxId, "gmail-primary");
  assert.equal("subject" in preparedMeta, false);
  assert.equal("text" in preparedMeta, false);

  const rejectionRow = byAction("draft_rejected").find(
    (row) => (JSON.parse(row.metadata) as { draftId?: string }).draftId === draftId,
  );
  assert.ok(rejectionRow, "draft_rejected audit row missing");

  const notFoundSends = byAction("send_rejected").filter(
    (row) => (JSON.parse(row.metadata) as { reason?: string }).reason === "not_found",
  );
  assert.ok(notFoundSends.length >= 1, "send_rejected not_found audit row missing");
  const notFoundMeta = JSON.parse(notFoundSends[0].metadata) as Record<string, unknown>;
  assert.equal("to" in notFoundMeta, false);
  assert.equal("subject" in notFoundMeta, false);
  assert.equal("text" in notFoundMeta, false);

  const dryRuns = byAction("send_dry_run");
  assert.ok(dryRuns.length >= 1);
  for (const row of rows) {
    const metadata = JSON.parse(row.metadata);
    assert.equal("text" in metadata, false);
    assert.equal("subject" in metadata, false);
    assert.equal("authorization" in metadata, false);
    assert.equal("token" in metadata, false);
    assert.equal("password" in metadata, false);
  }
  app.close();
});

test("audit metadata stays clean even when callers smuggle forbidden fields", async () => {
  const sanitized = sanitizeAuditMetadata({
    draftId: "draft_1",
    text: "泄漏正文",
    subject: "泄漏主题",
    token: "泄漏令牌",
    password: "泄漏密码",
    authorization: "Bearer 泄漏",
    reason: "stub_mailbox",
  });
  assert.deepEqual(Object.keys(sanitized).sort(), ["draftId", "reason"]);
});

test("dry-run remains the default so nothing transmits without an explicit switch", async () => {
  delete process.env.NX_INBOX_SEND_DRY_RUN;
  const app = await startApp();
  const sendsBefore = smtpCalls();
  const draft = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sessionA,
    body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "default-dryrun-1", subject: "默认干跑" }),
  });
  const response = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${draft.body.draftId}/send`,
    headers: sessionA,
    body: { confirmed: true },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.dryRun, true);
  assert.equal(response.body.sent, false);
  assert.equal(response.body.status, "prepared");
  assert.equal(smtpCalls(), sendsBefore);
  const snapshot = await call(app, {
    path: `/api/mail/drafts/${draft.body.draftId}`,
    headers: sessionA,
  });
  assert.equal(snapshot.body.draft.status, "prepared");
  app.close();
});

test("an invalid hourly quota refuses to start the app", async () => {
  process.env.NX_INBOX_SEND_HOURLY_LIMIT = "1.5";
  try {
    await assert.rejects(() => createApp(), /NX_INBOX_SEND_HOURLY_LIMIT/);
  } finally {
    delete process.env.NX_INBOX_SEND_HOURLY_LIMIT;
  }
});

test("session cookies only gain Secure when NX_INBOX_COOKIE_SECURE=true", async () => {
  delete process.env.NX_INBOX_COOKIE_SECURE;
  const app = await startApp();
  const port = (app.address() as { port: number }).port;
  const signup = async (email: string) =>
    fetch(`http://127.0.0.1:${port}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "long-enough-pass", terms: true }),
    });

  const plain = await signup("cookie-a@example.invalid");
  assert.equal(plain.status, 201);
  const plainCookie = plain.headers.get("set-cookie") ?? "";
  assert.match(plainCookie, /nx_inbox_session=/);
  assert.match(plainCookie, /HttpOnly/);
  assert.equal(plainCookie.includes("Secure"), false);
  app.close();

  process.env.NX_INBOX_COOKIE_SECURE = "true";
  try {
    const secureApp = await startApp();
    const secure = await fetch(
      `http://127.0.0.1:${(secureApp.address() as { port: number }).port}/api/auth/signup`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "cookie-b@example.invalid", password: "long-enough-pass", terms: true }),
      },
    );
    assert.equal(secure.status, 201);
    assert.match(secure.headers.get("set-cookie") ?? "", /Secure/);
    secureApp.close();
  } finally {
    delete process.env.NX_INBOX_COOKIE_SECURE;
  }
});

test("existing account guarantees keep holding under the new wiring", async () => {
  const identity = accounts.accountBearerIdentity({
    headers: { authorization: "Bearer personal-a" },
  } as never);
  assert.equal(identity?.userId, "user-a");
  assert.deepEqual([...(identity?.scopes ?? [])].sort(), ["draft", "organize", "read"]);
  assert.equal(identity?.scopes.has("send"), false);
});

test("organize rejects invalid actions, missing fields, foreign mailboxes, stub mailboxes and callers without the scope", async () => {
  const app = await startApp();

  const badAction = await call(app, {
    method: "POST",
    path: "/api/mail/messages/a-one-msg-1/organize",
    headers: sessionA,
    body: { mailboxId: USER_MAILBOX_ID, action: "delete" },
  });
  assert.equal(badAction.status, 400);
  assert.equal(badAction.body.error, "invalid_action");

  const missingMailbox = await call(app, {
    method: "POST",
    path: "/api/mail/messages/a-one-msg-1/organize",
    headers: sessionA,
    body: { action: "mark_read" },
  });
  assert.equal(missingMailbox.status, 400);
  assert.equal(missingMailbox.body.error, "invalid_request");

  const foreign = await call(app, {
    method: "POST",
    path: "/api/mail/messages/a-one-msg-1/organize",
    headers: sessionB,
    body: { mailboxId: USER_MAILBOX_ID, action: "mark_read" },
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.error, "mailbox_forbidden");

  const stub = await call(app, {
    method: "POST",
    path: "/api/mail/messages/gmail-message-001/organize",
    headers: readerAuth,
    body: { mailboxId: "gmail-primary", action: "mark_read" },
  });
  assert.equal(stub.status, 400);
  assert.equal(stub.body.error, "stub_mailbox");

  const noScope = await call(app, {
    method: "POST",
    path: "/api/mail/messages/a-one-msg-1/organize",
    headers: sendAuth,
    body: { mailboxId: USER_MAILBOX_ID, action: "mark_read" },
  });
  assert.equal(noScope.status, 403);
  assert.equal(noScope.body.error, "missing_scope");

  const sendTools = await mcp(app, "send-secret-token", "tools/list");
  const sendToolNames = sendTools.body.result.tools.map((tool: { name: string }) => tool.name);
  assert.equal(sendToolNames.includes("organize"), false);
  const mcpNoScope = await mcp(app, "send-secret-token", "tools/call", {
    name: "organize",
    arguments: { messageId: "a-one-msg-1", mailboxId: USER_MAILBOX_ID, action: "mark_read" },
  });
  assert.match(mcpNoScope.body.error.message, /missing scope: organize/);

  assert.equal(organizeWrites.flagsAdd.length, 0);
  assert.equal(organizeWrites.move.length, 0);

  const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
  const rows = db
    .prepare("SELECT metadata FROM audit WHERE action='organize' ORDER BY id")
    .all() as Array<{ metadata: string }>;
  db.close();
  const reasons = rows.map((row) => (JSON.parse(row.metadata) as { reason?: string }).reason);
  assert.deepEqual(reasons, ["invalid_action", "invalid_request", "mailbox_forbidden", "stub_mailbox"]);
  for (const row of rows) {
    const metadata = JSON.parse(row.metadata);
    assert.equal("text" in metadata, false);
    assert.equal("subject" in metadata, false);
  }
  app.close();
});

test("organize performs mark_read, archive and junk for the owning user and audits them", async () => {
  const app = await startApp();

  const markRead = await call(app, {
    method: "POST",
    path: "/api/mail/messages/a-one-msg-7/organize",
    headers: sessionA,
    body: { mailboxId: USER_MAILBOX_ID, action: "mark_read" },
  });
  assert.equal(markRead.status, 200);
  assert.equal(markRead.body.ok, true);
  assert.equal(markRead.body.action, "mark_read");
  assert.deepEqual(organizeWrites.flagsAdd, [{ uid: "7", flags: ["\\Seen"] }]);

  const listed = await mcp(app, "personal-a", "tools/list");
  const names = listed.body.result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(names.includes("organize"));
  assert.equal(names.includes("send"), false);

  const mcpArchive = await mcp(app, "personal-a", "tools/call", {
    name: "organize",
    arguments: { messageId: "a-one-msg-8", mailboxId: USER_MAILBOX_ID, action: "archive" },
  });
  assert.equal(mcpArchive.status, 200);
  assert.deepEqual(organizeWrites.move, [{ uid: "8", destination: "Archive" }]);

  const repeat = await call(app, {
    method: "POST",
    path: "/api/mail/messages/a-one-msg-7/organize",
    headers: sessionA,
    body: { mailboxId: USER_MAILBOX_ID, action: "mark_read" },
  });
  assert.equal(repeat.status, 200);
  assert.equal(organizeWrites.flagsAdd.length, 2);

  const junk = await call(app, {
    method: "POST",
    path: "/api/mail/messages/a-one-msg-9/organize",
    headers: personalA,
    body: { mailboxId: USER_MAILBOX_ID, action: "junk" },
  });
  assert.equal(junk.status, 200);
  assert.deepEqual(organizeWrites.move[1], { uid: "9", destination: "Junk" });

  const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
  const rows = db
    .prepare("SELECT actor, metadata FROM audit WHERE action='organize' ORDER BY id")
    .all() as Array<{ actor: string; metadata: string }>;
  db.close();
  const parsed = rows.map((row) => ({
    actor: row.actor,
    ...JSON.parse(row.metadata),
  })) as Array<{ actor: string } & Record<string, unknown>>;
  const okRows = parsed.filter((row) => row.outcome === "ok");
  assert.equal(okRows.length, 4);
  for (const row of parsed) {
    if (row.outcome === "ok")
      assert.deepEqual(Object.keys(row).filter((key) => key !== "actor").sort(), [
        "action",
        "mailboxId",
        "messageId",
        "outcome",
      ]);
    assert.equal("text" in row, false);
    assert.equal("subject" in row, false);
  }
  assert.ok(okRows.every((row) => row.actor === "user-a"));
  app.close();
});

test("organize reports folder_missing over HTTP without moving the message", async () => {
  organizeFolders = ["INBOX"];
  const movesBefore = organizeWrites.move.length;
  try {
    const app = await startApp();
    const response = await call(app, {
      method: "POST",
      path: "/api/mail/messages/a-one-msg-5/organize",
      headers: sessionA,
      body: { mailboxId: USER_MAILBOX_ID, action: "archive" },
    });
    assert.equal(response.status, 409);
    assert.equal(response.body.error, "folder_missing");
    assert.deepEqual(response.body.folders, ["Archive", "Archives", "INBOX.Archive"]);
    assert.equal(organizeWrites.move.length, movesBefore);

    const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
    const rows = db
      .prepare("SELECT metadata FROM audit WHERE action='organize' AND actor='user-a' ORDER BY id")
      .all() as Array<{ metadata: string }>;
    db.close();
    const failed = rows.map((row) => JSON.parse(row.metadata)).filter((metadata) => metadata.outcome === "failed");
    assert.ok(failed.length >= 1);
    const folderMissing = failed.find((metadata) => metadata.reason === "folder_missing");
    assert.ok(folderMissing, "folder_missing audit row missing");
    assert.equal(folderMissing.action, "archive");
    assert.equal(folderMissing.messageId, "a-one-msg-5");
    app.close();
  } finally {
    organizeFolders = ["INBOX", "Archive", "Junk"];
  }
});

test("the draft queue lists the caller's drafts by status and mailbox without the body", async () => {
  const app = await startApp();
  const bodyText = "队列正文不应出现在列表-queue-body";
  const created = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sessionA,
    body: prepareBody(USER_MAILBOX_ID, {
      idempotency_key: "queue-web-1",
      subject: "队列里的网页草稿",
      text: bodyText,
    }),
  });
  assert.equal(created.status, 201);
  const mcpDraft = await mcp(app, "personal-a", "tools/call", {
    name: "prepare_draft",
    arguments: {
      mailboxId: REAL_SEND_MAILBOX_ID,
      to: ["bob@example.invalid"],
      subject: "队列里的 MCP 草稿",
      text: "MCP 正文不应出现在列表-mcp-body",
      idempotency_key: "queue-mcp-1",
    },
  });
  assert.equal(mcpDraft.status, 200, JSON.stringify(mcpDraft.body));
  const mcpId = mcpDraft.body.result.structuredContent.draftId as string;

  const listed = await call(app, { path: "/api/mail/drafts", headers: sessionA });
  assert.equal(listed.status, 200);
  const mine = listed.body.drafts.filter((draft: { id: string }) =>
    [created.body.draftId, mcpId].includes(draft.id),
  );
  assert.equal(mine.length, 2);
  assert.equal(mine.find((draft: { id: string }) => draft.id === created.body.draftId).source, "web");
  assert.equal(mine.find((draft: { id: string }) => draft.id === mcpId).source, "mcp");
  assert.equal(mine.find((draft: { id: string }) => draft.id === mcpId).from, "a@example.test");
  assert.equal(JSON.stringify(listed.body).includes(bodyText), false);
  assert.equal(JSON.stringify(listed.body).includes("mcp-body"), false);
  assert.equal("text" in mine[0], false);

  const other = await call(app, { path: "/api/mail/drafts", headers: sessionB });
  assert.equal(
    other.body.drafts.some((draft: { id: string }) => [created.body.draftId, mcpId].includes(draft.id)),
    false,
  );
  const byMailbox = await call(app, {
    path: `/api/mail/drafts?status=prepared&mailboxId=${encodeURIComponent(REAL_SEND_MAILBOX_ID)}`,
    headers: sessionA,
  });
  assert.equal(byMailbox.body.drafts.some((draft: { id: string }) => draft.id === mcpId), true);
  assert.equal(byMailbox.body.drafts.some((draft: { id: string }) => draft.id === created.body.draftId), false);

  const rejected = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${created.body.draftId}/reject`,
    headers: sessionA,
    body: {},
  });
  assert.equal(rejected.status, 200);
  const rejectedList = await call(app, {
    path: "/api/mail/drafts?status=rejected",
    headers: sessionA,
  });
  assert.equal(
    rejectedList.body.drafts.some((draft: { id: string }) => draft.id === created.body.draftId),
    true,
  );
  const invalid = await call(app, { path: "/api/mail/drafts?status=nope", headers: sessionA });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, "invalid_status");
  app.close();
});

test("outbound rules block placeholder and duplicate sends without using quota", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  process.env.NX_INBOX_SEND_HOURLY_LIMIT = "2";
  const clock = new Date("2040-01-01T00:00:00.000Z");
  try {
    const app = await startApp({ now: () => clock });
    const baseline = smtpCalls(SMTP_A);
    const placeholder = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, {
        idempotency_key: "rule-placeholder-1",
        subject: "占位符拦截",
        text: "你好 {name}，这是规则测试",
      }),
    });
    const blocked = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${placeholder.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.body.error, "leftover_placeholder");
    assert.equal(smtpCalls(SMTP_A) - baseline, 0);
    const still = await call(app, {
      path: `/api/mail/drafts/${placeholder.body.draftId}`,
      headers: sessionA,
    });
    assert.equal(still.body.draft.status, "prepared");

    const unique = "完全重复规则专用正文";
    const firstDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, {
        idempotency_key: "rule-dup-1",
        subject: "重复规则第一封",
        text: unique,
      }),
    });
    const firstSend = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${firstDraft.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(firstSend.status, 200);
    assert.equal(firstSend.body.sent, true);

    const secondDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, {
        idempotency_key: "rule-dup-2",
        subject: "重复规则第一封",
        text: unique,
      }),
    });
    const duplicate = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${secondDraft.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(duplicate.status, 400);
    assert.equal(duplicate.body.error, "duplicate");
    assert.equal(smtpCalls(SMTP_A) - baseline, 1);
    const secondStill = await call(app, {
      path: `/api/mail/drafts/${secondDraft.body.draftId}`,
      headers: sessionA,
    });
    assert.equal(secondStill.body.draft.status, "prepared");

    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    db.prepare("UPDATE drafts SET sent_at=? WHERE id=?").run(
      new Date(clock.getTime() - 11 * 60 * 1000).toISOString(),
      firstDraft.body.draftId,
    );
    db.close();
    const afterWindow = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${secondDraft.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(afterWindow.status, 200);
    assert.equal(afterWindow.body.sent, true);
    assert.equal(smtpCalls(SMTP_A) - baseline, 2);

    const audit = new Database(process.env.NX_INBOX_AUDIT_PATH!);
    const reasons = audit
      .prepare("SELECT metadata FROM audit WHERE action='send_rejected'")
      .all() as Array<{ metadata: string }>;
    audit.close();
    const parsed = reasons.map((row) => JSON.parse(row.metadata) as Record<string, unknown>);
    assert.equal(parsed.some((row) => row.reason === "leftover_placeholder" && row.draftId === placeholder.body.draftId), true);
    assert.equal(parsed.some((row) => row.reason === "duplicate" && row.draftId === secondDraft.body.draftId), true);
    for (const row of parsed) {
      assert.equal(JSON.stringify(row).includes("{name}"), false);
      assert.equal(JSON.stringify(row).includes(unique), false);
      assert.equal("text" in row, false);
      assert.equal("subject" in row, false);
    }
    app.close();
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    delete process.env.NX_INBOX_SEND_HOURLY_LIMIT;
  }
});

test("audit query returns team-wide rows for admins, supports operator email/ID filter and mailbox actions, and never leaks secrets", async () => {
  const app = await startApp();
  try {
    const created = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(USER_MAILBOX_ID, {
        idempotency_key: "audit-list-1",
        subject: "审计列表主题不应出现",
        text: "审计列表正文不应出现",
      }),
    });
    const anonymous = await call(app, { path: "/api/audit" });
    assert.equal(anonymous.status, 401);
    const memberAudit = await call(app, { path: "/api/audit", headers: sessionB });
    assert.equal(memberAudit.status, 403);
    assert.equal(memberAudit.body.error, "admin_required");

    const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
    db.prepare("INSERT INTO audit (at, action, tool, actor, metadata) VALUES (?, ?, ?, ?, ?)").run(
      "2026-12-01T00:00:00.000Z",
      "send_rejected",
      "send",
      "user-a",
      JSON.stringify({
        draftId: "draft_poison",
        mailboxId: "box-poison",
        reason: "duplicate",
        subject: "泄漏主题-poison-subject",
        text: "泄漏正文-poison-body",
        token: "poison-token",
        password: "poison-password",
      }),
    );
    db.prepare("INSERT INTO audit (at, action, tool, actor, metadata) VALUES (?, ?, ?, ?, ?)").run(
      "2026-12-01T00:01:00.000Z",
      "message_read",
      "read",
      "user-b",
      JSON.stringify({ messageId: "only-b", mailboxId: "box-b" }),
    );
    db.close();

    const own = await call(app, { path: "/api/audit?action=draft_prepared&operator=user-a", headers: sessionA });
    assert.equal(own.status, 200);
    assert.equal(own.body.records.every((row: { action: string; actor: string }) => row.action === "draft_prepared" && row.actor === "user-a"), true);
    assert.equal(own.body.records.some((row: { draftId: string }) => row.draftId === created.body.draftId), true);
    const raw = JSON.stringify(own.body);
    assert.equal(raw.includes("审计列表主题不应出现"), false);
    assert.equal(raw.includes("审计列表正文不应出现"), false);

    // Team-wide query (empty operator) includes user-b rows for admin while still stripping sensitive fields
    const teamWide = await call(app, { path: "/api/audit", headers: sessionA });
    assert.equal(teamWide.status, 200);
    const poison = teamWide.body.records.find((row: { draftId: string | null }) => row.draftId === "draft_poison");
    assert.ok(poison);
    assert.equal(poison.reason, "duplicate");
    assert.equal(poison.mailboxId, "box-poison");
    assert.equal("subject" in poison, false);
    assert.equal("text" in poison, false);
    assert.equal("metadata" in poison, false);
    const teamRaw = JSON.stringify(teamWide.body);
    assert.equal(teamRaw.includes("poison-subject"), false);
    assert.equal(teamRaw.includes("poison-body"), false);
    assert.equal(teamRaw.includes("poison-token"), false);
    assert.equal(teamRaw.includes("poison-password"), false);
    assert.equal(teamWide.body.records.some((row: { actor: string; mailboxId: string | null }) => row.actor === "user-b" && row.mailboxId === "box-b"), true);

    // Filter by actor ID or member email
    for (const op of ["user-b", "b@example.invalid"]) {
      const byOperator = await call(app, {
        path: `/api/audit?operator=${encodeURIComponent(op)}`,
        headers: sessionA,
      });
      assert.equal(byOperator.status, 200);
      assert.ok(byOperator.body.records.length > 0);
      assert.equal(byOperator.body.records.every((row: { actor: string }) => row.actor === "user-b"), true);
      assert.equal(byOperator.body.records.some((row: { mailboxId: string | null }) => row.mailboxId === "box-b"), true);
    }

    // Mailbox config audit actions are valid query actions
    for (const action of ["mailbox_connected", "mailbox_updated", "mailbox_state_changed", "mailbox_deleted"]) {
      const res = await call(app, { path: `/api/audit?action=${action}`, headers: sessionA });
      assert.equal(res.status, 200);
    }

    const invalid = await call(app, { path: "/api/audit?action=drop_table", headers: sessionA });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "invalid_action");
  } finally {
    app.close();
  }
});

test("prepare_draft accepts a connectionId and sent drafts return empty ruleWarnings", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  const clock = new Date("2041-01-01T00:00:00.000Z");
  try {
    const app = await startApp({ now: () => clock });
    const prepared = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: "a-two",
        to: ["bob@example.invalid"],
        subject: "连接 ID 起草测试",
        text: "直接传 connectionId 创建草稿并发送",
        idempotency_key: "conn-id-draft-1",
      },
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    const draftId = prepared.body.result.structuredContent.draftId as string;

    const beforeSend = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
    assert.equal(beforeSend.status, 200);
    assert.equal(beforeSend.body.draft.mailboxId, REAL_SEND_MAILBOX_ID);
    assert.equal(beforeSend.body.draft.status, "prepared");
    assert.deepEqual(beforeSend.body.ruleWarnings, []);

    const forbidden = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: "b-two",
        to: ["bob@example.invalid"],
        subject: "跨用户连接 ID",
        text: "不应允许使用他人连接 ID",
        idempotency_key: "conn-id-draft-forbidden",
      },
    });
    assert.equal(forbidden.status, 200);
    assert.match(forbidden.body.error.message, /unknown mailbox/);

    const sent = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.sent, true);

    const afterSend = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
    assert.equal(afterSend.status, 200);
    assert.equal(afterSend.body.draft.status, "sent");
    assert.equal(afterSend.body.draft.text, "");
    assert.deepEqual(afterSend.body.ruleWarnings, []);
    app.close();
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
});

test("MCP prepare_draft validates replyToMessageId, rejects missing or foreign messages, and emits SMTP reply headers", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  const archiveSuffix = Buffer.from("Archive").toString("base64url");
  const archiveMailboxId = `a-two-${archiveSuffix}`;
  const origListMailboxes = patchable.listMailboxes;
  const origRead = ImapSmtpProvider.prototype.read;
  const clock = new Date("2041-02-01T00:00:00.000Z");

  patchable.listMailboxes = async function (this: unknown): Promise<Mailbox[]> {
    const config = (this as PatchableProvider).suppliedConfig;
    if (!config) return [];
    const base: Mailbox[] = [
      {
        id: `${config.idPrefix ?? "imap"}-${USER_MAILBOX_SUFFIX}`,
        displayName: "INBOX",
        address: config.address ?? "",
        provider: "imap",
        status: "connected",
        connectionId: config.idPrefix,
        folderRole: "inbox",
      },
    ];
    if (config.idPrefix === "a-two") {
      base.push({
        id: archiveMailboxId,
        displayName: "Archive",
        address: config.address ?? "",
        provider: "imap",
        status: "connected",
        connectionId: "a-two",
        folderRole: "archive",
      });
    }
    return base;
  };
  ImapSmtpProvider.prototype.read = async function (messageId: string, mailboxId?: string) {
    if (messageId === "a-two-msg-101" && mailboxId === REAL_SEND_MAILBOX_ID) {
      return {
        id: "a-two-msg-101",
        mailboxId: REAL_SEND_MAILBOX_ID,
        subject: "合同审核",
        from: "client@example.invalid",
        to: ["a-two@example.test"],
        receivedAt: "2041-01-31T10:00:00.000Z",
        labels: ["INBOX"],
        text: "请确认附件合同条款。",
        internetMessageId: "<contract-101@client.example.invalid>",
        references: ["<contract-root@client.example.invalid>"],
      };
    }
    if (messageId === "a-two-msg-202" && mailboxId === archiveMailboxId) {
      return {
        id: "a-two-msg-202",
        mailboxId: archiveMailboxId,
        subject: "归档项目沟通",
        from: "pm@example.invalid",
        to: ["a-two@example.test"],
        receivedAt: "2041-01-30T10:00:00.000Z",
        labels: ["Archive"],
        text: "归档里的原邮件。",
        internetMessageId: "<archive-202@pm.example.invalid>",
      };
    }
    return null;
  };

  try {
    const app = await startApp({ now: () => clock });

    const listed = await mcp(app, "personal-a", "tools/list", {});
    const prepareTool = (listed.body.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, { description?: string }> } }>)
      .find((tool) => tool.name === "prepare_draft");
    assert.ok(prepareTool?.inputSchema.properties.replyToMessageId?.description);
    assert.ok(prepareTool?.inputSchema.properties.replyToMailboxId?.description);

    const bogus = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["client@example.invalid"],
        subject: "Re: 不存在",
        text: "测试无效 replyToMessageId",
        replyToMessageId: "bogus-id-xyz",
        idempotency_key: "reply-bogus-1",
      },
    });
    assert.equal(bogus.status, 200);
    assert.match(bogus.body.error.message, /not_found/);

    const blank = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["client@example.invalid"],
        subject: "Re: 空白",
        text: "测试空白 replyToMessageId",
        replyToMessageId: "   ",
        idempotency_key: "reply-blank-1",
      },
    });
    assert.equal(blank.status, 200);
    assert.match(blank.body.error.message, /invalid_request/);

    const foreignConn = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["client@example.invalid"],
        subject: "Re: 跨连接",
        text: "不能跨邮箱连接回复",
        replyToMessageId: "a-one-msg-1",
        idempotency_key: "reply-foreign-1",
      },
    });
    assert.equal(foreignConn.status, 200);
    assert.match(foreignConn.body.error.message, /mailbox_forbidden/);

    const prepared = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: "a-two",
        to: ["client@example.invalid"],
        subject: "Re: 合同审核",
        text: "条款已确认，可以签署。",
        replyToMessageId: "a-two-msg-101",
        idempotency_key: "reply-valid-1",
      },
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    const draft = prepared.body.result.structuredContent;
    assert.equal(draft.status, "prepared");
    assert.equal(draft.replyToMessageId, "a-two-msg-101");
    assert.equal(draft.inReplyTo, "<contract-101@client.example.invalid>");
    assert.deepEqual(draft.references, [
      "<contract-root@client.example.invalid>",
      "<contract-101@client.example.invalid>",
    ]);

    const replay = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: "a-two",
        to: ["client@example.invalid"],
        subject: "Re: 合同审核",
        text: "条款已确认，可以签署。",
        replyToMessageId: "a-two-msg-101",
        idempotency_key: "reply-valid-1",
      },
    });
    assert.equal(replay.body.result.structuredContent.draftId, draft.draftId);
    assert.equal(replay.body.result.structuredContent.created, false);
    assert.equal(replay.body.result.structuredContent.inReplyTo, "<contract-101@client.example.invalid>");

    const inspected = await mcp(app, "personal-a", "tools/call", {
      name: "get_draft",
      arguments: { draftId: draft.draftId },
    });
    assert.equal(inspected.body.result.structuredContent.draft.replyToMessageId, "a-two-msg-101");
    assert.equal(inspected.body.result.structuredContent.draft.inReplyTo, "<contract-101@client.example.invalid>");
    assert.deepEqual(inspected.body.result.structuredContent.draft.references, [
      "<contract-root@client.example.invalid>",
      "<contract-101@client.example.invalid>",
    ]);

    const smtpBefore = smtpCalls(SMTP_A);
    const sent = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draft.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.sent, true);
    assert.equal(smtpCalls(SMTP_A), smtpBefore + 1);
    const delivered = smtpMailLog.at(-1)!.mail;
    assert.equal(delivered.replyToMessageId, "a-two-msg-101");
    assert.equal(delivered.inReplyTo, "<contract-101@client.example.invalid>");
    assert.deepEqual(delivered.references, [
      "<contract-root@client.example.invalid>",
      "<contract-101@client.example.invalid>",
    ]);

    const archiveReply = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["pm@example.invalid"],
        subject: "Re: 归档项目沟通",
        text: "回复归档文件夹中的原邮件。",
        replyToMessageId: "a-two-msg-202",
        replyToMailboxId: archiveMailboxId,
        idempotency_key: "reply-archive-1",
      },
    });
    assert.equal(archiveReply.status, 200, JSON.stringify(archiveReply.body));
    assert.equal(archiveReply.body.result.structuredContent.inReplyTo, "<archive-202@pm.example.invalid>");
    assert.deepEqual(archiveReply.body.result.structuredContent.references, [
      "<archive-202@pm.example.invalid>",
    ]);

    app.close();
  } finally {
    patchable.listMailboxes = origListMailboxes;
    ImapSmtpProvider.prototype.read = origRead;
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
});

test("per-mailbox signatures configure independently, expose to API/UI, apply above reply quotes, and honor overrides", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  const clock = new Date("2041-03-01T00:00:00.000Z");
  const app = await startApp({ now: () => clock });
  try {
    // 1. Non-owner cannot set signature; invalid payloads are rejected with 400
    assert.equal(
      (
        await call(app, {
          method: "POST",
          path: "/api/account/mailboxes/a-one/signature",
          headers: sessionB,
          body: { signature: "入侵签名" },
        })
      ).status,
      404,
    );
    for (const invalidBody of [
      {},
      { signature: 123 },
      { signature: "bad\x00sig" },
      { signature: "x".repeat(2001) },
      { enabled: "false" },
    ]) {
      const bad = await call(app, {
        method: "POST",
        path: "/api/account/mailboxes/a-one/signature",
        headers: sessionA,
        body: invalidBody,
      });
      assert.equal(bad.status, 400, JSON.stringify({ invalidBody, bad }));
      assert.equal(bad.body.error, "invalid_request");
    }

    // 2. Owner configures independent signatures on a-one and a-two
    const setOne = await call(app, {
      method: "POST",
      path: "/api/account/mailboxes/a-one/signature",
      headers: sessionA,
      body: { signature: "签名一号\r\nAlice  \r\n" },
    });
    assert.equal(setOne.status, 200);
    assert.deepEqual(setOne.body, {
      ok: true,
      connectionId: "a-one",
      signature: "签名一号\nAlice",
      signatureEnabled: true,
    });

    const setTwo = await call(app, {
      method: "POST",
      path: "/api/account/mailboxes/a-two/signature",
      headers: sessionA,
      body: { signature: "-- \n签名二号\nWork" },
    });
    assert.equal(setTwo.status, 200);
    assert.deepEqual(setTwo.body, {
      ok: true,
      connectionId: "a-two",
      signature: "--\n签名二号\nWork",
      signatureEnabled: true,
    });

    // 3. OAuth connection supports signatures and deleteMailboxConnection cleans up mailbox_signatures
    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    db.prepare(
      "INSERT INTO user_oauth_connections (id,user_id,provider,address,refresh_token_cipher,scope,status,enabled,created_at,updated_at,tenant) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      "a-oauth-sig",
      "user-a",
      "google",
      "oauth-sig@gmail.test",
      encryptForTest("oauth-refresh"),
      "openid email",
      "connected",
      1,
      "",
      "",
      "google",
    );
    db.close();

    const setOauth = await call(app, {
      method: "POST",
      path: "/api/account/mailboxes/a-oauth-sig/signature",
      headers: sessionA,
      body: { signature: "Gmail Signature" },
    });
    assert.equal(setOauth.status, 200);
    assert.equal(setOauth.body.signature, "Gmail Signature");

    // 4. Account mailbox list & MCP list_mailbox_connections include signatures
    const acctList = await call(app, { path: "/api/account/mailboxes", headers: sessionA });
    assert.equal(acctList.status, 200);
    const acctOne = (acctList.body.mailboxes as Array<Record<string, unknown>>).find((m) => m.id === "a-one");
    const acctTwo = (acctList.body.mailboxes as Array<Record<string, unknown>>).find((m) => m.id === "a-two");
    const acctThree = (acctList.body.mailboxes as Array<Record<string, unknown>>).find((m) => m.id === "a-three");
    const acctOauth = (acctList.body.oauth as Array<Record<string, unknown>>).find((m) => m.id === "a-oauth-sig");
    assert.equal(acctOne?.signature, "签名一号\nAlice");
    assert.equal(acctOne?.signatureEnabled, true);
    assert.equal(acctTwo?.signature, "--\n签名二号\nWork");
    assert.equal(acctTwo?.signatureEnabled, true);
    assert.equal(acctThree?.signature, "");
    assert.equal(acctThree?.signatureEnabled, true);
    assert.equal(acctOauth?.signature, "Gmail Signature");
    assert.equal(acctOauth?.signatureEnabled, true);

    const mcpConns = await mcp(app, "personal-a", "tools/call", {
      name: "list_mailbox_connections",
      arguments: {},
    });
    assert.equal(mcpConns.status, 200);
    const mcpOne = (mcpConns.body.result.structuredContent.mailboxes as Array<Record<string, unknown>>).find((m) => m.id === "a-one");
    const mcpOauth = (mcpConns.body.result.structuredContent.oauth as Array<Record<string, unknown>>).find((m) => m.id === "a-oauth-sig");
    assert.equal(mcpOne?.signature, "签名一号\nAlice");
    assert.equal(mcpOne?.signatureEnabled, true);
    assert.equal(mcpOauth?.signature, "Gmail Signature");

    const delOauth = await call(app, {
      method: "DELETE",
      path: "/api/account/mailboxes/a-oauth-sig",
      headers: sessionA,
    });
    assert.equal(delOauth.status, 200);
    const checkDb = new Database(process.env.NX_INBOX_AUTH_PATH!);
    const leftoverSig = checkDb.prepare("SELECT * FROM mailbox_signatures WHERE connection_id='a-oauth-sig'").get();
    checkDb.close();
    assert.equal(leftoverSig, undefined);

    // 5. GET /api/mail/mailboxes exposes signatures to owner and shared members, leaving unconfigured unchanged
    const mailBoxesA = await call(app, { path: "/api/mail/mailboxes", headers: sessionA });
    assert.equal(mailBoxesA.status, 200);
    const boxOneA = (mailBoxesA.body.mailboxes as Array<Record<string, unknown>>).find((m) => m.id === USER_MAILBOX_ID);
    const boxThreeA = (mailBoxesA.body.mailboxes as Array<Record<string, unknown>>).find((m) => m.id === INVALID_SENDER_MAILBOX_ID);
    assert.equal(boxOneA?.signature, "签名一号\nAlice");
    assert.equal(boxOneA?.signatureEnabled, true);
    assert.equal("signature" in (boxThreeA ?? {}), false);
    assert.equal("signatureEnabled" in (boxThreeA ?? {}), false);

    await call(app, {
      method: "POST",
      path: "/api/account/grants",
      headers: sessionA,
      body: { userId: "user-b", mailboxId: "a-one", level: "draft" },
    });
    const mailBoxesB = await call(app, { path: "/api/mail/mailboxes", headers: sessionB });
    const sharedOneB = (mailBoxesB.body.mailboxes as Array<Record<string, unknown>>).find((m) => m.id === USER_MAILBOX_ID);
    assert.equal(sharedOneB?.signature, "签名一号\nAlice");
    assert.equal(sharedOneB?.signatureEnabled, true);
    assert.equal(
      (
        await call(app, {
          method: "POST",
          path: "/api/account/mailboxes/a-one/signature",
          headers: sessionB,
          body: { signature: "共享成员不能修改" },
        })
      ).status,
      404,
    );

    // 6. MCP prepare_draft schema & validation
    const listedTools = await mcp(app, "personal-a", "tools/list", {});
    const prepareTool = (listedTools.body.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, { type?: string }> } }>)
      .find((t) => t.name === "prepare_draft");
    assert.equal(prepareTool?.inputSchema.properties.includeSignature?.type, "boolean");

    const badInclude = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: USER_MAILBOX_ID,
        to: ["alice@example.invalid"],
        subject: "无效参数",
        text: "正文",
        includeSignature: "no",
        idempotency_key: "sig-bad-include",
      },
    });
    assert.match(badInclude.body.error.message, /invalid_request/);

    // 7. MCP prepare_draft uses a-one signature, REST POST /api/mail/drafts uses a-two signature
    const mcpDraftOne = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: "a-one",
        to: ["alice@example.invalid"],
        subject: "一号邮箱草稿",
        text: "请查收一号邮件。",
        idempotency_key: "sig-mcp-one",
      },
    });
    assert.equal(mcpDraftOne.status, 200, JSON.stringify(mcpDraftOne.body));
    const mcpDraftOneDetail = await call(app, {
      path: `/api/mail/drafts/${mcpDraftOne.body.result.structuredContent.draftId}`,
      headers: sessionA,
    });
    assert.equal(mcpDraftOneDetail.body.draft.text, "请查收一号邮件。\n\n-- \n签名一号\nAlice");

    const restDraftTwo = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["bob@example.invalid"],
        subject: "二号邮箱草稿",
        text: "请查收二号邮件。",
        idempotency_key: "sig-rest-two",
      },
    });
    assert.equal(restDraftTwo.status, 201);
    const restDraftTwoDetail = await call(app, {
      path: `/api/mail/drafts/${restDraftTwo.body.draftId}`,
      headers: sessionA,
    });
    assert.equal(restDraftTwoDetail.body.draft.text, "请查收二号邮件。\n\n-- \n签名二号\nWork");

    // 8. Reply places signature at end of THIS reply above ----- 原邮件 -----
    const replyText = "已收到，本周五前完成。\n\n----- 原邮件 -----\n发件人: client@example.invalid\n请尽快回复。";
    const expectedReplyText =
      "已收到，本周五前完成。\n\n-- \n签名二号\nWork\n\n----- 原邮件 -----\n发件人: client@example.invalid\n请尽快回复。";
    const replyDraft = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["client@example.invalid"],
        subject: "Re: 项目进度",
        text: replyText,
        idempotency_key: "sig-reply-quote",
      },
    });
    assert.equal(replyDraft.status, 200);
    const replyDraftId = replyDraft.body.result.structuredContent.draftId as string;
    const replyDetail = await call(app, { path: `/api/mail/drafts/${replyDraftId}`, headers: sessionA });
    assert.equal(replyDetail.body.draft.text, expectedReplyText);

    // 9. includeSignature: false omits signature
    const noSigMcp = await mcp(app, "personal-a", "tools/call", {
      name: "prepare_draft",
      arguments: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["bob@example.invalid"],
        subject: "跳过签名",
        text: "无签名正文。",
        includeSignature: false,
        idempotency_key: "sig-omit-mcp",
      },
    });
    const noSigMcpDetail = await call(app, {
      path: `/api/mail/drafts/${noSigMcp.body.result.structuredContent.draftId}`,
      headers: sessionA,
    });
    assert.equal(noSigMcpDetail.body.draft.text, "无签名正文。");

    const noSigRest = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["bob@example.invalid"],
        subject: "REST跳过签名",
        text: "REST无签名。",
        includeSignature: false,
        idempotency_key: "sig-omit-rest",
      },
    });
    const noSigRestDetail = await call(app, {
      path: `/api/mail/drafts/${noSigRest.body.draftId}`,
      headers: sessionA,
    });
    assert.equal(noSigRestDetail.body.draft.text, "REST无签名。");

    // 10. Disabling signature preserves text and omits from newly prepared drafts
    const disableTwo = await call(app, {
      method: "POST",
      path: "/api/account/mailboxes/a-two/signature",
      headers: sessionA,
      body: { enabled: false },
    });
    assert.equal(disableTwo.status, 200);
    assert.deepEqual(disableTwo.body, {
      ok: true,
      connectionId: "a-two",
      signature: "--\n签名二号\nWork",
      signatureEnabled: false,
    });
    const disabledDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["bob@example.invalid"],
        subject: "停用签名后起草",
        text: "签名停用时不应附加。",
        idempotency_key: "sig-disabled-draft",
      },
    });
    const disabledDetail = await call(app, {
      path: `/api/mail/drafts/${disabledDraft.body.draftId}`,
      headers: sessionA,
    });
    assert.equal(disabledDetail.body.draft.text, "签名停用时不应附加。");

    const explicitOnDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: {
        mailboxId: REAL_SEND_MAILBOX_ID,
        to: ["bob@example.invalid"],
        subject: "停用签名后单封开启",
        text: "本次手动附加签名。",
        includeSignature: true,
        idempotency_key: "sig-disabled-override-on",
      },
    });
    const explicitOnDetail = await call(app, {
      path: `/api/mail/drafts/${explicitOnDraft.body.draftId}`,
      headers: sessionA,
    });
    assert.equal(explicitOnDetail.body.draft.text, "本次手动附加签名。\n\n-- \n签名二号\nWork");

    // 11. Confirmed send transmits exact snapshot text with signature above quote
    const smtpBefore = smtpCalls(SMTP_A);
    const sent = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${replyDraftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.sent, true);
    assert.equal(smtpCalls(SMTP_A), smtpBefore + 1);
    assert.equal(smtpMailLog.at(-1)?.mail.text, expectedReplyText);
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    const cleanupDb = new Database(process.env.NX_INBOX_AUTH_PATH!);
    cleanupDb.prepare("DELETE FROM mailbox_signatures WHERE connection_id IN ('a-one', 'a-two', 'a-oauth-sig')").run();
    cleanupDb.prepare("DELETE FROM mailbox_grants WHERE user_id='user-b' AND mailbox_id='a-one'").run();
    cleanupDb.prepare("DELETE FROM user_oauth_connections WHERE id='a-oauth-sig'").run();
    cleanupDb.close();
    app.close();
  }
});

test("downloadAttachment blocks infected attachments on REST (403) and MCP with audit, while allowing clean files", async () => {
  const prevHost = process.env.CLAMAV_HOST;
  const prevPort = process.env.CLAMAV_PORT;
  const clamServer = createTcpServer((socket) => {
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => {
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      const marker = buf.indexOf("zINSTREAM\0");
      if (marker < 0) return;
      let offset = marker + "zINSTREAM\0".length;
      const bodyChunks: Buffer[] = [];
      let sawEnd = false;
      while (offset + 4 <= buf.length) {
        const size = buf.readUInt32BE(offset);
        offset += 4;
        if (size === 0) {
          sawEnd = true;
          break;
        }
        if (offset + size > buf.length) return;
        bodyChunks.push(buf.subarray(offset, offset + size));
        offset += size;
      }
      if (!sawEnd) return;
      const content = Buffer.concat(bodyChunks).toString("utf8");
      const verdict = content.includes("EICAR")
        ? "stream: Eicar-Test-Signature FOUND\0"
        : "stream: OK\0";
      socket.end(verdict);
    });
  });
  await new Promise<void>((resolve) => clamServer.listen(0, "127.0.0.1", resolve));
  const clamPort = (clamServer.address() as { port: number }).port;
  process.env.CLAMAV_HOST = "127.0.0.1";
  process.env.CLAMAV_PORT = String(clamPort);

  const provider: Provider = {
    kind: "imap",
    matchesMailbox: (id) => id === "scan-dl-box",
    async listMailboxes() {
      return [];
    },
    async search() {
      return [];
    },
    async read() {
      return null;
    },
    async organize() {},
    async downloadAttachment(_msgId, _boxId, index) {
      if (index === 0) {
        return {
          name: "virus.exe",
          contentType: "application/octet-stream",
          size: 10,
          content: Buffer.from("EICAR-TEST", "utf8"),
        };
      }
      if (index === 1) {
        return {
          name: "safe.txt",
          contentType: "text/plain",
          size: 4,
          content: Buffer.from("safe", "utf8"),
        };
      }
      return null;
    },
  };
  const app = await startApp({ providers: new ProviderRegistry([], false, false, [provider]) });
  try {
    const restBlocked = await call(app, {
      path: "/api/mail/messages/msg-scan/attachments/0?mailboxId=scan-dl-box",
      headers: readerAuth,
    });
    assert.equal(restBlocked.status, 403);
    assert.equal(restBlocked.body.ok, false);
    assert.equal(restBlocked.body.error, "infected_attachment");
    assert.equal(restBlocked.body.message, "附件未通过病毒扫描，已阻止下载");

    const mcpBlocked = await mcp(app, "reader-secret-token", "tools/call", {
      name: "download_attachment",
      arguments: { messageId: "msg-scan", mailboxId: "scan-dl-box", index: 0 },
    });
    assert.equal(mcpBlocked.status, 200);
    assert.match(String(mcpBlocked.body.error?.message ?? ""), /^infected_attachment:/);

    const addr = app.address();
    if (!addr || typeof addr === "string") throw new Error("server not listening");
    const restClean = await fetch(
      `http://127.0.0.1:${addr.port}/api/mail/messages/msg-scan/attachments/1?mailboxId=scan-dl-box`,
      { headers: readerAuth },
    );
    assert.equal(restClean.status, 200);
    assert.equal(await restClean.text(), "safe");

    const mcpClean = await mcp(app, "reader-secret-token", "tools/call", {
      name: "download_attachment",
      arguments: { messageId: "msg-scan", mailboxId: "scan-dl-box", index: 1 },
    });
    assert.equal(mcpClean.status, 200);
    assert.equal(mcpClean.body.result.structuredContent.name, "safe.txt");

    const audit = new Database(process.env.NX_INBOX_AUDIT_PATH!);
    const rows = audit
      .prepare(
        "SELECT json_extract(metadata, '$.outcome') AS outcome, json_extract(metadata, '$.reason') AS reason FROM audit WHERE action='message_read' AND tool='download_attachment' AND json_extract(metadata, '$.messageId')='msg-scan' ORDER BY id",
      )
      .all() as Array<{ outcome: string; reason: string | null }>;
    audit.close();
    assert.deepEqual(rows, [
      { outcome: "failed", reason: "infected" },
      { outcome: "failed", reason: "infected" },
      { outcome: "ok", reason: null },
      { outcome: "ok", reason: null },
    ]);
  } finally {
    if (prevHost === undefined) delete process.env.CLAMAV_HOST;
    else process.env.CLAMAV_HOST = prevHost;
    if (prevPort === undefined) delete process.env.CLAMAV_PORT;
    else process.env.CLAMAV_PORT = prevPort;
    app.close();
    clamServer.close();
  }
});

test("GET /api/mail/drafts/:id exposes canConfirm, MCP initialize reports 0.9.1, and draft_prepared preserves replyToMessageId in audit", async () => {
  const app = await startApp();
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  try {
    const init = await mcp(app, "personal-a", "initialize", {});
    assert.equal(init.status, 200);
    assert.deepEqual(init.body.result.serverInfo, { name: "nx-inbox", version: "0.9.1" });

    const drafted = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "can-confirm-1" }),
    });
    assert.equal(drafted.status, 201);
    const draftId = String(drafted.body.draftId);

    const ownerView = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
    assert.equal(ownerView.status, 200);
    assert.equal(ownerView.body.canConfirm, true);

    db.prepare("INSERT OR REPLACE INTO mailbox_grants (user_id, mailbox_id, level) VALUES ('user-b', 'a-two', 'draft')").run();
    const draftGranteeView = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionB });
    assert.equal(draftGranteeView.status, 403);

    const bDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionB,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "can-confirm-2" }),
    });
    assert.equal(bDraft.status, 201);
    const bDraftDetail = await call(app, { path: `/api/mail/drafts/${bDraft.body.draftId}`, headers: sessionB });
    assert.equal(bDraftDetail.status, 200);
    assert.equal(bDraftDetail.body.canConfirm, false);

    db.prepare("INSERT OR REPLACE INTO mailbox_grants (user_id, mailbox_id, level) VALUES ('user-b', 'a-two', 'confirm')").run();
    const confirmGranteeView = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionB });
    assert.equal(confirmGranteeView.status, 200);
    assert.equal(confirmGranteeView.body.canConfirm, true);

    const origRead = ImapSmtpProvider.prototype.read;
    ImapSmtpProvider.prototype.read = async (messageId, mailboxId) => ({
      id: messageId,
      mailboxId: mailboxId ?? REAL_SEND_MAILBOX_ID,
      subject: "原主题",
      from: "sender@example.test",
      to: ["a@example.test"],
      receivedAt: "2026-12-01T00:00:00.000Z",
      labels: ["INBOX"],
      text: "原正文",
      messageIdHeader: "<orig-audit-1@example.test>",
    });
    try {
      const replyDraft = await call(app, {
        method: "POST",
        path: "/api/mail/drafts",
        headers: sessionA,
        body: prepareBody(REAL_SEND_MAILBOX_ID, {
          idempotency_key: "audit-reply-meta-1",
          replyToMessageId: "a-two-msg-audit-1",
        }),
      });
      assert.equal(replyDraft.status, 201);
      const audit = new Database(process.env.NX_INBOX_AUDIT_PATH!);
      const row = audit
        .prepare(
          "SELECT json_extract(metadata, '$.replyToMessageId') AS replyToMessageId FROM audit WHERE action='draft_prepared' AND json_extract(metadata, '$.draftId')=?",
        )
        .get(replyDraft.body.draftId) as { replyToMessageId: string | null } | undefined;
      audit.close();
      assert.equal(row?.replyToMessageId, "a-two-msg-audit-1");
    } finally {
      ImapSmtpProvider.prototype.read = origRead;
    }
  } finally {
    db.prepare("DELETE FROM mailbox_grants WHERE user_id='user-b' AND mailbox_id='a-two'").run();
    db.close();
    app.close();
  }
});

test("static NX_INBOX_API_TOKEN stays scoped to its own actor in GET /api/audit and cannot read user audit logs", async () => {
  const app = await startApp();
  try {
    const drafted = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: prepareBody(REAL_SEND_MAILBOX_ID, { idempotency_key: "static-audit-scope-1" }),
    });
    assert.equal(drafted.status, 201);

    const staticAudit = await call(app, {
      path: "/api/audit",
      headers: readerAuth,
    });
    assert.equal(staticAudit.status, 200);
    assert.ok(Array.isArray(staticAudit.body.records));
    assert.equal(
      staticAudit.body.records.some((r: { actor: string }) => r.actor === "user-a" || r.actor === "user-b"),
      false,
      "static bearer token must not see user-a or user-b audit records",
    );

    const staticCrossOperator = await call(app, {
      path: "/api/audit?operator=user-a",
      headers: readerAuth,
    });
    assert.equal(staticCrossOperator.status, 200);
    assert.deepEqual(staticCrossOperator.body.records, []);
  } finally {
    app.close();
  }
});
