import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import Database from "better-sqlite3";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-graph-"));
process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
process.env.NX_INBOX_AUDIT_PATH = join(directory, "audit.sqlite");
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_CREDENTIALS_KEY = "0".repeat(64);
process.env.NX_INBOX_API_TOKEN = "reader-secret-token";
process.env.NX_INBOX_SEND_TOKEN = "send-secret-token";
delete process.env.MS_CLIENT_ID;
delete process.env.MS_CLIENT_SECRET;
delete process.env.MS_TENANT;
delete process.env.MS_REDIRECT_URI;

const { createApp } = await import("./server.js");
const accounts = await import("./accounts.js");
const graphModule = await import("./graph-provider.js");
const { MailCache } = await import("./mail-cache.js");
const { ProviderRegistry } = await import("./providers.js");
await accounts.initializeAccounts();

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const credentialKey = Buffer.alloc(32, 0);

function encryptForTest(value: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", credentialKey, nonce);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decryptForTest(value: string): string {
  const packed = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", credentialKey, packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString("utf8");
}

function seed(): void {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const insertUser = db.prepare(
    "INSERT INTO users (id,email,password_hash,verified,created_at) VALUES (?,?,?,?,?)",
  );
  insertUser.run("user-a", "a@example.invalid", "", 1, "");
  insertUser.run("user-b", "b@example.invalid", "", 1, "");
  const insertSession = db.prepare(
    "INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)",
  );
  insertSession.run(tokenHash("session-a"), "user-a", Date.now() + 60000);
  insertSession.run(tokenHash("session-b"), "user-b", Date.now() + 60000);
  const insertToken = db.prepare(
    "INSERT INTO user_api_tokens (token_hash,user_id,secret,created_at) VALUES (?,?,?,?)",
  );
  insertToken.run(tokenHash("personal-a"), "user-a", encryptForTest("personal-a"), "");
  db.close();
}
seed();

const issuedRefreshTokens: string[] = [];
const tokenRequests: Array<Record<string, string>> = [];
const requestPaths: string[] = [];
const sendMailBodies: Array<Record<string, unknown>> = [];
const replyDraftPatches: Array<Record<string, unknown>> = [];
const replyDraftAttachments: Array<Record<string, unknown>> = [];
const deletedDraftIds: string[] = [];
let tokenCounter = 0;
let failSendMail = false;
let failReplyPatch = false;
let failMoves = false;

function fakeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  let value = "";
  for await (const chunk of req) value += chunk;
  return value;
}

const inboxMessages = [
  {
    id: "graph-msg-1",
    subject: "季度财务报告",
    from: { emailAddress: { address: "finance@tenant.example" } },
    receivedDateTime: "2026-11-30T08:00:00Z",
    isRead: false,
  },
  {
    id: "graph-msg-2",
    subject: "周末活动通知",
    from: { emailAddress: { address: "social@tenant.example" } },
    receivedDateTime: "2026-11-30T09:00:00Z",
    isRead: true,
    body: { contentType: "text", content: "正文里有暗号葡萄" },
  },
];

const fakeEndpoints = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    requestPaths.push(`${req.method} ${pathname}`);
    if (req.method === "POST" && pathname === "/token") {
      const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
      tokenRequests.push(params);
      if (params.grant_type === "authorization_code") {
        if (
          params.code === "good-code" &&
          params.client_id === "test-client-id" &&
          params.client_secret === "test-client-secret" &&
          params.redirect_uri === "http://127.0.0.1/nx-inbox/onboarding/connect"
        ) {
          tokenCounter += 1;
          const refreshToken = `rt-${tokenCounter}`;
          issuedRefreshTokens.push(refreshToken);
          fakeJson(res, 200, {
            token_type: "Bearer",
            scope: graphModule.GRAPH_OAUTH_SCOPE,
            access_token: `at-${tokenCounter}`,
            refresh_token: refreshToken,
            expires_in: 3600,
          });
          return;
        }
        fakeJson(res, 400, { error: "invalid_grant" });
        return;
      }
      if (params.grant_type === "refresh_token") {
        if (params.refresh_token === "stale-token") {
          fakeJson(res, 401, { error: "invalid_grant" });
          return;
        }
        if (params.refresh_token?.startsWith("rt-") && params.client_id === "test-client-id" && params.client_secret === "test-client-secret") {
          tokenCounter += 1;
          const refreshToken = `rt-${tokenCounter}`;
          issuedRefreshTokens.push(refreshToken);
          fakeJson(res, 200, {
            token_type: "Bearer",
            scope: graphModule.GRAPH_OAUTH_SCOPE,
            access_token: `at-${tokenCounter}`,
            refresh_token: refreshToken,
            expires_in: 3600,
          });
          return;
        }
        fakeJson(res, 400, { error: "invalid_grant" });
        return;
      }
      fakeJson(res, 400, { error: "unsupported_grant_type" });
      return;
    }
    if (!req.headers.authorization?.startsWith("Bearer at-")) {
      fakeJson(res, 401, { error: "invalid_token" });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me") {
      fakeJson(res, 200, { mail: "owner@tenant.example", userPrincipalName: "owner@tenant.example" });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me/mailFolders") {
      fakeJson(res, 200, {
        value: [
          { id: "folderA", displayName: "Inbox" },
          { id: "folderB", displayName: "Archive" },
        ],
      });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me/mailFolders/folderA") {
      fakeJson(res, 200, { id: "folderA", displayName: "Inbox" });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me/mailFolders/folderB") {
      fakeJson(res, 200, { id: "folderB", displayName: "Archive" });
      return;
    }
    if (
      req.method === "GET" &&
      (pathname === "/graph/me/mailFolders/inbox/messages" || pathname === "/graph/me/mailFolders/folderA/messages")
    ) {
      fakeJson(res, 200, { value: inboxMessages });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me/mailFolders/folderB/messages") {
      fakeJson(res, 200, {
        value: [
          {
            id: "graph-msg-3",
            subject: "归档备份完成",
            from: { emailAddress: { address: "backup@tenant.example" } },
            receivedDateTime: "2026-11-30T07:00:00Z",
            isRead: true,
          },
        ],
      });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me/messages/graph-msg-1") {
      fakeJson(res, 200, {
        id: "graph-msg-1",
        subject: "季度财务报告",
        from: { emailAddress: { address: "finance@tenant.example" } },
        toRecipients: [{ emailAddress: { address: "owner@tenant.example" } }],
        receivedDateTime: "2026-11-30T08:00:00Z",
        isRead: false,
        conversationId: "conv-finance",
        internetMessageId: "<graph-msg-1@tenant.example>",
        internetMessageHeaders: [
          { name: "References", value: "<graph-root-0@tenant.example>" },
        ],
        body: { contentType: "text", content: "这是季度财务报告的正文内容。" },
        attachments: [
          {
            id: "att-1",
            name: "报告.pdf",
            contentType: "application/pdf",
            size: 2048,
            contentBytes: "U0hPVUxETk9UTGVLRElSRUNUT1JZQllURVM=",
          },
        ],
      });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me/messages/graph-msg-html") {
      fakeJson(res, 200, {
        id: "graph-msg-html",
        subject: "HTML 通知",
        from: { emailAddress: { address: "news@tenant.example" } },
        toRecipients: [{ emailAddress: { address: "owner@tenant.example" } }],
        receivedDateTime: "2026-11-30T10:00:00Z",
        isRead: true,
        body: {
          contentType: "html",
          content: '<p>你好</p><script>alert(1)</script><a href="javascript:alert(1)">点</a>',
        },
        attachments: [],
      });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me/messages/graph-msg-1/attachments/att-1") {
      fakeJson(res, 200, {
        id: "att-1",
        name: "报告.pdf",
        contentType: "application/pdf",
        size: 27,
        contentBytes: "U0hPVUxETk9UTGVLRElSRUNUT1JZQllURVM=",
      });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me/messages/graph-msg-big") {
      fakeJson(res, 200, {
        id: "graph-msg-big",
        subject: "大附件",
        attachments: [{ id: "att-big", name: "huge.bin", contentType: "application/octet-stream", size: 11 * 1024 * 1024 }],
      });
      return;
    }
    if (req.method === "GET" && pathname === "/graph/me/messages") {
      const filter = url.searchParams.get("$filter") ?? "";
      if (filter.includes("conv-finance")) {
        fakeJson(res, 200, {
          value: [
            {
              id: "graph-msg-1",
              subject: "季度财务报告",
              from: { emailAddress: { address: "finance@tenant.example" } },
              receivedDateTime: "2026-11-30T08:00:00Z",
              isRead: false,
              parentFolderId: "folderA",
              conversationId: "conv-finance",
            },
            {
              id: "graph-msg-1b",
              subject: "Re: 季度财务报告",
              from: { emailAddress: { address: "owner@tenant.example" } },
              receivedDateTime: "2026-11-30T11:00:00Z",
              isRead: true,
              parentFolderId: "folderA",
              conversationId: "conv-finance",
            },
          ],
        });
        return;
      }
      fakeJson(res, 404, { error: "not_found" });
      return;
    }
    if (req.method === "POST" && pathname === "/graph/me/sendMail") {
      const raw = await readBody(req);
      if (failSendMail) {
        failSendMail = false;
        fakeJson(res, 500, { error: "fake_send_failed" });
        return;
      }
      sendMailBodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(202).end();
      return;
    }
    if (req.method === "POST" && pathname === "/graph/me/messages/graph-msg-1/createReply") {
      await readBody(req);
      fakeJson(res, 201, { id: "graph-reply-draft-1", conversationId: "conv-finance" });
      return;
    }
    if (req.method === "PATCH" && pathname === "/graph/me/messages/graph-reply-draft-1") {
      const raw = await readBody(req);
      if (failReplyPatch) {
        failReplyPatch = false;
        fakeJson(res, 500, { error: "fake_patch_failed" });
        return;
      }
      replyDraftPatches.push(JSON.parse(raw) as Record<string, unknown>);
      fakeJson(res, 200, { id: "graph-reply-draft-1" });
      return;
    }
    if (req.method === "POST" && pathname === "/graph/me/messages/graph-reply-draft-1/attachments") {
      const raw = await readBody(req);
      replyDraftAttachments.push(JSON.parse(raw) as Record<string, unknown>);
      fakeJson(res, 201, { id: "reply-att-1" });
      return;
    }
    if (req.method === "POST" && pathname === "/graph/me/messages/graph-reply-draft-1/send") {
      await readBody(req);
      res.writeHead(202).end();
      return;
    }
    if (req.method === "DELETE" && pathname === "/graph/me/messages/graph-reply-draft-1") {
      deletedDraftIds.push("graph-reply-draft-1");
      res.writeHead(204).end();
      return;
    }
    if (req.method === "PATCH" && pathname === "/graph/me/messages/graph-msg-1") {
      await readBody(req);
      fakeJson(res, 200, { id: "graph-msg-1", isRead: true });
      return;
    }
    if (req.method === "POST" && pathname === "/graph/me/messages/graph-msg-1/move") {
      await readBody(req);
      if (failMoves) {
        fakeJson(res, 500, { error: "fake_move_failed" });
        return;
      }
      fakeJson(res, 201, { id: "graph-msg-1", parentFolderId: "archive" });
      return;
    }
    fakeJson(res, 404, { error: "not_found" });
  })().catch(() => fakeJson(res, 500, { error: "fake_endpoint_failure" }));
});

await new Promise<void>((resolve) => fakeEndpoints.listen(0, "127.0.0.1", resolve));
const fakeAddress = fakeEndpoints.address();
if (!fakeAddress || typeof fakeAddress === "string") throw new Error("fake endpoint not listening");
const fakePort = fakeAddress.port;
graphModule.setGraphEndpointsOverride({
  authorizeBase: `http://127.0.0.1:${fakePort}`,
  graphBase: `http://127.0.0.1:${fakePort}/graph`,
});

type Response = { status: number; body: any; headers: Headers };

async function call(
  server: HttpServer,
  init: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
    redirect?: "follow" | "manual" | "error";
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
    redirect: init.redirect,
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : {},
  };
}

async function listen(app: HttpServer): Promise<void> {
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
}

const startedApps: HttpServer[] = [];

async function startApp(): Promise<HttpServer> {
  const app = await createApp();
  await listen(app);
  startedApps.push(app);
  return app;
}

function closeApp(app: HttpServer): void {
  app.closeAllConnections();
  app.close();
}

const sessionA = { cookie: "nx_inbox_session=session-a" };
const sessionB = { cookie: "nx_inbox_session=session-b" };
const personalA = { authorization: "Bearer personal-a" };

function connectionRows(): Array<{
  id: string;
  user_id: string;
  provider: string;
  address: string;
  refresh_token_cipher: string;
  scope: string;
  status: string;
  enabled: number;
  last_error: string | null;
}> {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const rows = db.prepare("SELECT * FROM user_oauth_connections ORDER BY created_at, id").all() as Array<{
    id: string;
    user_id: string;
    provider: string;
    address: string;
    refresh_token_cipher: string;
    scope: string;
    status: string;
    enabled: number;
    last_error: string | null;
  }>;
  db.close();
  return rows;
}

async function connectGraph(session: Record<string, string>, userLabel: string): Promise<string> {
  const app = await startApp();
  const start = await call(app, { path: "/api/account/oauth/microsoft/start", headers: session });
  assert.equal(start.status, 200, `${userLabel} start failed: ${JSON.stringify(start.body)}`);
  const state = new URL(start.body.authorizeUrl).searchParams.get("state");
  assert.ok(state);
  const callback = await call(app, {
    path: `/api/account/oauth/microsoft/callback?code=good-code&state=${encodeURIComponent(state)}`,
    headers: session,
    redirect: "manual",
  });
  assert.equal(callback.status, 302, `${userLabel} callback failed`);
  assert.ok((callback.headers.get("location") ?? "").includes("oauth=connected"));
  closeApp(app);
  return state;
}

test("without MS_CLIENT_ID the connect entry returns 503 oauth_not_configured", async () => {
  const app = await startApp();
  const start = await call(app, { path: "/api/account/oauth/microsoft/start", headers: sessionA });
  assert.equal(start.status, 503);
  assert.equal(start.body.error, "oauth_not_configured");
  assert.match(start.body.message, /Azure 应用/);
  assert.equal(connectionRows().length, 0);
  closeApp(app);
});

test("the start route issues a session-bound authorize url without leaking the client secret", async () => {
  process.env.MS_CLIENT_ID = "test-client-id";
  process.env.MS_CLIENT_SECRET = "test-client-secret";
  process.env.MS_REDIRECT_URI = "http://127.0.0.1/nx-inbox/onboarding/connect";
  const app = await startApp();
  const anonymous = await call(app, { path: "/api/account/oauth/microsoft/start" });
  assert.equal(anonymous.status, 401);

  const start = await call(app, { path: "/api/account/oauth/microsoft/start", headers: sessionA });
  assert.equal(start.status, 200);
  const authorizeUrl = new URL(start.body.authorizeUrl);
  assert.equal(authorizeUrl.pathname, "/authorize");
  assert.equal(authorizeUrl.searchParams.get("client_id"), "test-client-id");
  assert.equal(authorizeUrl.searchParams.get("response_type"), "code");
  assert.equal(authorizeUrl.searchParams.get("redirect_uri"), "http://127.0.0.1/nx-inbox/onboarding/connect");
  assert.equal(authorizeUrl.searchParams.get("scope"), graphModule.GRAPH_OAUTH_SCOPE);
  assert.ok(authorizeUrl.searchParams.get("state"));
  assert.equal(start.body.authorizeUrl.includes("test-client-secret"), false);
  closeApp(app);
});

test("an unknown state never writes a connection row", async () => {
  const app = await startApp();
  const callback = await call(app, {
    path: "/api/account/oauth/microsoft/callback?code=good-code&state=does-not-exist",
    headers: sessionA,
    redirect: "manual",
  });
  assert.equal(callback.status, 302);
  assert.ok((callback.headers.get("location") ?? "").includes("oauth=state_invalid"));
  assert.equal(connectionRows().length, 0);
  closeApp(app);
});

test("a successful callback stores an encrypted refresh token for the session user", async () => {
  await connectGraph(sessionA, "user-a");
  const rows = connectionRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, "user-a");
  assert.equal(rows[0].provider, "microsoft");
  assert.equal(rows[0].address, "owner@tenant.example");
  assert.equal(rows[0].status, "connected");
  assert.equal(rows[0].enabled, 1);
  assert.equal(rows[0].scope, graphModule.GRAPH_OAUTH_SCOPE);
  assert.notEqual(rows[0].refresh_token_cipher, issuedRefreshTokens.at(-1));

  const fileBytes = readFileSync(process.env.NX_INBOX_AUTH_PATH!);
  for (const token of issuedRefreshTokens) {
    assert.equal(fileBytes.includes(Buffer.from(token, "utf8")), false, "refresh token plaintext found in database file");
  }
  assert.equal(decryptForTest(rows[0].refresh_token_cipher), issuedRefreshTokens.at(-1));
});

test("the state is single use and bound to the issuing session", async () => {
  const state = await (async () => {
    const app = await startApp();
    const start = await call(app, { path: "/api/account/oauth/microsoft/start", headers: sessionA });
    closeApp(app);
    return new URL(start.body.authorizeUrl).searchParams.get("state")!;
  })();

  const app = await startApp();
  const foreign = await call(app, {
    path: `/api/account/oauth/microsoft/callback?code=good-code&state=${encodeURIComponent(state)}`,
    headers: sessionB,
    redirect: "manual",
  });
  assert.equal(foreign.status, 302);
  assert.ok((foreign.headers.get("location") ?? "").includes("oauth=state_invalid"));
  const foreignRows = connectionRows().filter((row) => row.user_id === "user-b");
  assert.equal(foreignRows.length, 0);

  const replay = await call(app, {
    path: `/api/account/oauth/microsoft/callback?code=good-code&state=${encodeURIComponent(state)}`,
    headers: sessionA,
    redirect: "manual",
  });
  assert.equal(replay.status, 302);
  assert.ok((replay.headers.get("location") ?? "").includes("oauth=state_invalid"));
  const rowsForA = connectionRows().filter((row) => row.user_id === "user-a");
  assert.equal(rowsForA.length, 1, "replaying a consumed state must not add or change rows");
  closeApp(app);
});

test("an expired state is rejected and writes nothing", async () => {
  const app = await startApp();
  const start = await call(app, { path: "/api/account/oauth/microsoft/start", headers: sessionA });
  const state = new URL(start.body.authorizeUrl).searchParams.get("state")!;
  const realNow = Date.now();
  accounts.oauthStateStore.now = () => realNow + 11 * 60 * 1000;
  try {
    const callback = await call(app, {
      path: `/api/account/oauth/microsoft/callback?code=good-code&state=${encodeURIComponent(state)}`,
      headers: sessionA,
      redirect: "manual",
    });
    assert.equal(callback.status, 302);
    assert.ok((callback.headers.get("location") ?? "").includes("oauth=state_invalid"));
    assert.equal(connectionRows().length, 1);
  } finally {
    accounts.oauthStateStore.now = () => Date.now();
  }
  closeApp(app);
});

test("reconnecting the same address rotates the stored ciphertext", async () => {
  const before = connectionRows()[0];
  await connectGraph(sessionA, "user-a");
  const rows = connectionRows();
  assert.equal(rows.length, 1, "reconnecting must update the existing row, not insert a second one");
  const after = rows[0];
  assert.equal(after.id, before.id);
  assert.notEqual(after.refresh_token_cipher, before.refresh_token_cipher);
  assert.equal(decryptForTest(after.refresh_token_cipher), issuedRefreshTokens.at(-1));
  assert.notEqual(decryptForTest(after.refresh_token_cipher), issuedRefreshTokens[0]);
  assert.equal(after.status, "connected");
});

async function graphInboxMailboxId(app: HttpServer): Promise<string> {
  const listed = await call(app, { path: "/api/mail/mailboxes", headers: sessionA });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const inbox = (listed.body.mailboxes as Array<{ id: string; displayName: string; provider: string; address: string }>).find(
    (mailbox) => mailbox.provider === "outlook" && mailbox.displayName === "Inbox",
  );
  assert.ok(inbox, "graph inbox folder missing from mailbox list");
  assert.equal(inbox.address, "owner@tenant.example");
  return inbox.id;
}

test("graph mailboxes appear in the mailbox list and search filters by subject and sender", async () => {
  const app = await startApp();
  const graphInboxId = await graphInboxMailboxId(app);

  const subjectSearch = await call(app, { path: "/api/mail/search?query=%E8%B4%A2%E5%8A%A1", headers: sessionA });
  assert.equal(subjectSearch.status, 200);
  const subjectHits = subjectSearch.body.messages as Array<{ subject: string }>;
  assert.equal(subjectHits.length, 1);
  assert.equal(subjectHits[0].subject, "季度财务报告");

  const senderSearch = await call(app, {
    path: "/api/mail/search?query=&sender=social@tenant.example",
    headers: sessionA,
  });
  assert.equal(senderSearch.status, 200);
  const senderHits = senderSearch.body.messages as Array<{ from: string }>;
  assert.equal(senderHits.length, 1);
  assert.equal(senderHits[0].from, "social@tenant.example");
  closeApp(app);
});

test("graph read returns the body and attachment metadata without attachment bytes", async () => {
  const app = await startApp();
  const graphInboxId = await graphInboxMailboxId(app);
  const search = await call(app, { path: "/api/mail/search?query=%E8%B4%A2%E5%8A%A1", headers: sessionA });
  const messageId = (search.body.messages as Array<{ id: string }>)[0].id;
  const read = await call(app, {
    path: `/api/mail/messages/${encodeURIComponent(messageId)}?mailboxId=${encodeURIComponent(graphInboxId)}`,
    headers: sessionA,
  });
  assert.equal(read.status, 200);
  const message = read.body.message;
  assert.equal(message.subject, "季度财务报告");
  assert.equal(message.text, "这是季度财务报告的正文内容。");
  assert.deepEqual(message.attachments, [
    { name: "报告.pdf", contentType: "application/pdf", size: 2048, index: 0, downloadable: true },
  ]);
  assert.equal(JSON.stringify(read.body).includes("contentBytes"), false);
  assert.equal("html" in message, false);
  closeApp(app);
});

test("a personal token still cannot send through a graph mailbox", async () => {
  const app = await startApp();
  const graphInboxId = await graphInboxMailboxId(app);
  const prepared = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: { ...sessionA, "idempotency-key": "graph-draft-1" },
    body: { mailboxId: graphInboxId, to: ["alice@example.invalid"], cc: [], bcc: [], subject: "Graph 草稿", text: "Graph 草稿正文", idempotency_key: "" },
  });
  assert.equal(prepared.status, 201, JSON.stringify(prepared.body));

  const listed = await call(app, { method: "POST", path: "/mcp", headers: personalA, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  const names = (listed.body.result.tools as Array<{ name: string }>).map((tool) => tool.name);
  assert.equal(names.includes("send"), false);

  const mcpSend = await call(app, {
    method: "POST",
    path: "/mcp",
    headers: personalA,
    body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send", arguments: { draftId: prepared.body.draftId, confirmed: true } } },
  });
  assert.match(mcpSend.body.error.message, /missing scope: send/);

  const sendsBefore = requestPaths.length;
  assert.equal(requestPaths.slice(sendsBefore).some((entry) => entry.includes("sendMail")), false);
  closeApp(app);
});

test("graph send submits exactly once through the guard and repeats return the same id", async () => {
  const app = await startApp();
  const graphInboxId = await graphInboxMailboxId(app);
  const prepared = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: { ...sessionA, "idempotency-key": "graph-send-1" },
    body: { mailboxId: graphInboxId, to: ["alice@example.invalid"], cc: [], bcc: [], subject: "Graph 发送", text: "Graph 发送正文", idempotency_key: "" },
  });
  assert.equal(prepared.status, 201);
  const draftId = prepared.body.draftId;

  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const sendsBefore = requestPaths.filter((entry) => entry.includes("sendMail")).length;
    const send = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(send.status, 200, JSON.stringify(send.body));
    assert.equal(send.body.sent, true);
    assert.match(String(send.body.providerMessageId), /^graph-sent-/);
    const providerMessageId = send.body.providerMessageId;

    const sendMailCalls = requestPaths.filter((entry) => entry.includes("sendMail")).length - sendsBefore;
    assert.equal(sendMailCalls, 1);
    assert.equal(sendMailBodies.length >= 1, true);
    const body = sendMailBodies.at(-1)!;
    assert.equal(body.saveToSentItems, true);
    const message = body.message as { subject: string; body: { content: string }; toRecipients: Array<{ emailAddress: { address: string } }> };
    assert.equal(message.subject, "Graph 发送");
    assert.equal(message.body.content, "Graph 发送正文");
    assert.deepEqual(message.toRecipients, [{ emailAddress: { address: "alice@example.invalid" } }]);

    const repeat = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.body.providerMessageId, providerMessageId);
    assert.equal(
      requestPaths.filter((entry) => entry.includes("sendMail")).length - sendsBefore,
      1,
    );

    const after = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionA });
    assert.equal(after.body.draft.status, "sent");
    assert.equal(after.body.draft.text, "");
    assert.deepEqual(after.body.draft.to, ["alice@example.invalid"]);
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
  closeApp(app);
});

test("concurrent graph confirmations submit exactly once", async () => {
  const app = await startApp();
  const graphInboxId = await graphInboxMailboxId(app);
  const prepared = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: { ...sessionA, "idempotency-key": "graph-concurrent-1" },
    body: { mailboxId: graphInboxId, to: ["alice@example.invalid"], cc: [], bcc: [], subject: "Graph 并发", text: "Graph 并发正文", idempotency_key: "" },
  });
  const draftId = prepared.body.draftId;
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const sendsBefore = requestPaths.filter((entry) => entry.includes("sendMail")).length;
    const [first, second] = await Promise.all([
      call(app, { method: "POST", path: `/api/mail/drafts/${draftId}/send`, headers: sessionA, body: { confirmed: true } }),
      call(app, { method: "POST", path: `/api/mail/drafts/${draftId}/send`, headers: sessionA, body: { confirmed: true } }),
    ]);
    assert.equal(
      requestPaths.filter((entry) => entry.includes("sendMail")).length - sendsBefore,
      1,
    );
    for (const response of [first, second]) {
      assert.ok(response.status === 200 || response.status === 409, `unexpected status ${response.status}`);
    }
    if (first.status === 200 && second.status === 200) {
      assert.equal(first.body.providerMessageId, second.body.providerMessageId);
    }
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
  closeApp(app);
});

test("a gmail draft never reaches the graph endpoint even with dry-run off", async () => {
  const app = await startApp();
  const prepared = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: { authorization: "Bearer send-secret-token", "idempotency-key": "gmail-not-graph-1" },
    body: { mailboxId: "gmail-primary", to: ["alice@example.invalid"], cc: [], bcc: [], subject: "s", text: "t", idempotency_key: "" },
  });
  assert.equal(prepared.status, 201, JSON.stringify(prepared.body));
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const sendsBefore = requestPaths.filter((entry) => entry.includes("sendMail")).length;
    const send = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${prepared.body.draftId}/send`,
      headers: { authorization: "Bearer send-secret-token" },
      body: { confirmed: true },
    });
    assert.equal(send.status, 400, JSON.stringify(send.body));
    assert.equal(send.body.error, "stub_mailbox");
    assert.equal(requestPaths.filter((entry) => entry.includes("sendMail")).length, sendsBefore);
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
  closeApp(app);
});

test("graph organize marks read, archives and junks through well-known folders", async () => {
  const app = await startApp();
  const graphInboxId = await graphInboxMailboxId(app);
  const connectionId = connectionRows()[0].id;
  const messageId = `${connectionId}-msg-${Buffer.from("graph-msg-1", "utf8").toString("base64url")}`;

  const patchBefore = requestPaths.filter((entry) => entry.startsWith("PATCH /graph/me/messages/")).length;
  const read = await call(app, {
    method: "POST",
    path: `/api/mail/messages/${encodeURIComponent(messageId)}/organize`,
    headers: sessionA,
    body: { mailboxId: graphInboxId, action: "mark_read" },
  });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(requestPaths.filter((entry) => entry.startsWith("PATCH /graph/me/messages/")).length - patchBefore, 1);

  const moveBefore = requestPaths.filter((entry) => entry.endsWith("/move")).length;
  const archive = await call(app, {
    method: "POST",
    path: `/api/mail/messages/${encodeURIComponent(messageId)}/organize`,
    headers: sessionA,
    body: { mailboxId: graphInboxId, action: "archive" },
  });
  assert.equal(archive.status, 200, JSON.stringify(archive.body));
  const junk = await call(app, {
    method: "POST",
    path: `/api/mail/messages/${encodeURIComponent(messageId)}/organize`,
    headers: sessionA,
    body: { mailboxId: graphInboxId, action: "junk" },
  });
  assert.equal(junk.status, 200, JSON.stringify(junk.body));
  assert.equal(requestPaths.filter((entry) => entry.endsWith("/move")).length - moveBefore, 2);

  const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
  const organizeRows = db
    .prepare("SELECT metadata FROM audit WHERE action='organize'")
    .all() as Array<{ metadata: string }>;
  db.close();
  const okRows = organizeRows.filter(
    (row) => (JSON.parse(row.metadata) as { outcome?: string; action?: string }).outcome === "ok",
  );
  assert.equal(okRows.length >= 3, true);
  const actions = okRows.map((row) => (JSON.parse(row.metadata) as { action?: string }).action);
  assert.deepEqual(actions.slice(-3), ["mark_read", "archive", "junk"]);
  closeApp(app);
});

test("a failed graph move keeps the message in place and never deletes", async () => {
  const app = await startApp();
  const graphInboxId = await graphInboxMailboxId(app);
  const connectionId = connectionRows()[0].id;
  const messageId = `${connectionId}-msg-${Buffer.from("graph-msg-1", "utf8").toString("base64url")}`;

  failMoves = true;
  const pathsBefore = requestPaths.length;
  try {
    const failed = await call(app, {
      method: "POST",
      path: `/api/mail/messages/${encodeURIComponent(messageId)}/organize`,
      headers: sessionA,
      body: { mailboxId: graphInboxId, action: "archive" },
    });
    assert.equal(failed.status, 400);
    assert.equal(failed.body.error, "organize_failed");
    assert.equal(requestPaths.slice(pathsBefore).some((entry) => entry.startsWith("DELETE")), false);
    assert.equal(requestPaths.slice(pathsBefore).some((entry) => entry.endsWith("/move")), true);

    const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
    const rows = db
      .prepare("SELECT metadata FROM audit WHERE action='organize' ORDER BY id DESC LIMIT 1")
      .all() as Array<{ metadata: string }>;
    db.close();
    const meta = JSON.parse(rows[0].metadata) as { outcome?: string };
    assert.equal(meta.outcome, "failed");
  } finally {
    failMoves = false;
  }
  closeApp(app);
});

test("a failed refresh marks the connection needs_reauth without leaking tokens", async () => {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const row = db.prepare("SELECT id FROM user_oauth_connections WHERE user_id='user-a' AND address='owner@tenant.example'").get() as { id: string };
  db.prepare("UPDATE user_oauth_connections SET refresh_token_cipher=? WHERE id=?").run(encryptForTest("stale-token"), row.id);
  db.prepare("INSERT INTO user_oauth_connections (id,user_id,provider,address,refresh_token_cipher,scope,status,enabled,created_at,updated_at) VALUES ('user-graph-second','user-a','microsoft','second@tenant.example',?,'offline_access User.Read Mail.ReadWrite Mail.Send','connected',1,'','')").run(encryptForTest(`rt-${++tokenCounter}`));
  issuedRefreshTokens.push(`rt-${tokenCounter}`);
  db.close();

  const staleInboxId = `${row.id}-${Buffer.from("folderA", "utf8").toString("base64url")}`;
  const app = await startApp();
  const direct = await call(app, { path: `/api/mail/search?query=&mailboxId=${encodeURIComponent(staleInboxId)}`, headers: sessionA });
  assert.equal(direct.status, 400);
  assert.equal(direct.body.error, graphModule.GRAPH_CONNECTION_FAILED);

  const across = await call(app, { path: "/api/mail/search?query=%E5%91%A8%E6%9C%AB", headers: sessionA });
  assert.equal(across.status, 200);
  const messages = across.body.messages as Array<{ subject: string }>;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].subject, "周末活动通知");
  assert.equal((across.body.mailboxErrors as unknown[]).length >= 1, true);

  const afterRow = connectionRows().find((entry) => entry.id === row.id)!;
  assert.equal(afterRow.status, "needs_reauth");
  assert.equal(afterRow.last_error, "Microsoft authorization requires reconnection");
  assert.equal(afterRow.last_error?.includes("stale-token"), false);
  assert.equal(/at-\d+/.test(afterRow.last_error ?? ""), false);
  closeApp(app);
});

test("graph body search, html read, attachment download and thread stay within their bounds", async () => {
  const owner = connectionRows().find((entry) => entry.address === "owner@tenant.example");
  assert.ok(owner);
  const repair = new Database(process.env.NX_INBOX_AUTH_PATH!);
  repair.prepare("UPDATE user_oauth_connections SET refresh_token_cipher=?, status='connected', enabled=1, last_error=NULL WHERE id=?").run(encryptForTest("rt-1"), owner.id);
  repair.close();
  const app = await startApp();
  const graphInboxId = await graphInboxMailboxId(app);
  const hidden = await call(app, {
    path: "/api/mail/search?query=%E8%91%A1%E8%90%84",
    headers: sessionA,
  });
  assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
  assert.equal(hidden.body.messages.length, 0);
  assert.match(hidden.body.matchScope, /主题、发件人/);
  const bodyHit = await call(app, {
    path: "/api/mail/search?query=%E8%91%A1%E8%90%84&includeBody=1",
    headers: sessionA,
  });
  assert.equal(bodyHit.status, 200, JSON.stringify(bodyHit.body));
  assert.equal(bodyHit.body.messages.length >= 1, true);
  assert.equal(
    (bodyHit.body.messages as Array<{ subject: string }>).every((message) => message.subject === "周末活动通知"),
    true,
  );
  assert.equal(bodyHit.body.matchScope, "主题、发件人、正文");

  const connectionId = owner.id;
  const htmlId = `${connectionId}-msg-${Buffer.from("graph-msg-html", "utf8").toString("base64url")}`;
  const htmlRead = await call(app, {
    path: `/api/mail/messages/${encodeURIComponent(htmlId)}?mailboxId=${encodeURIComponent(graphInboxId)}`,
    headers: sessionA,
  });
  assert.equal(htmlRead.status, 200);
  assert.match(htmlRead.body.message.text, /你好/);
  assert.equal(htmlRead.body.message.text.includes("<script"), false);
  assert.equal(htmlRead.body.message.html.includes("<script"), false);
  assert.equal(htmlRead.body.message.html.includes("javascript:"), false);
  assert.match(htmlRead.body.message.html, /<p>你好<\/p>/);

  const mcpRead = await call(app, {
    method: "POST",
    path: "/mcp",
    headers: personalA,
    body: {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "read", arguments: { messageId: htmlId, mailboxId: graphInboxId } },
    },
  });
  const mcpText = JSON.stringify(mcpRead.body.result);
  assert.equal(mcpText.includes("<p>"), false);
  assert.equal(mcpText.includes("html"), false);
  assert.match(mcpText, /你好/);

  const messageId = `${connectionId}-msg-${Buffer.from("graph-msg-1", "utf8").toString("base64url")}`;
  const download = await fetch(
    `http://127.0.0.1:${(app.address() as { port: number }).port}/api/mail/messages/${encodeURIComponent(messageId)}/attachments/0?mailboxId=${encodeURIComponent(graphInboxId)}`,
    { headers: sessionA },
  );
  assert.equal(download.status, 200);
  const bytes = Buffer.from(await download.arrayBuffer());
  const downloadedText = bytes.toString("utf8");
  assert.equal(downloadedText.includes("\0"), false);
  assert.equal(downloadedText.length > 0, true);
  const db = new Database(process.env.NX_INBOX_AUDIT_PATH!);
  const audits = db.prepare("SELECT metadata FROM audit WHERE tool='download_attachment'").all() as Array<{ metadata: string }>;
  db.close();
  assert.equal(audits.length >= 1, true);
  assert.equal(audits.some((row) => row.metadata.includes(downloadedText) || row.metadata.includes("contentBytes")), false);

  const bigId = `${connectionId}-msg-${Buffer.from("graph-msg-big", "utf8").toString("base64url")}`;
  const tooBig = await call(app, {
    path: `/api/mail/messages/${encodeURIComponent(bigId)}/attachments/0?mailboxId=${encodeURIComponent(graphInboxId)}`,
    headers: sessionA,
  });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.error, "attachment_too_large");

  const thread = await call(app, {
    path: `/api/mail/messages/${encodeURIComponent(messageId)}/thread?mailboxId=${encodeURIComponent(graphInboxId)}`,
    headers: sessionA,
  });
  assert.equal(thread.status, 200);
  assert.equal(thread.body.messages.length, 2);

  const folderB = `${connectionId}-${Buffer.from("folderB", "utf8").toString("base64url")}`;
  const moved = await call(app, {
    method: "POST",
    path: `/api/mail/messages/${encodeURIComponent(messageId)}/organize`,
    headers: sessionA,
    body: { mailboxId: graphInboxId, action: "move", destinationMailboxId: folderB },
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const starred = await call(app, {
    method: "POST",
    path: `/api/mail/messages/${encodeURIComponent(messageId)}/organize`,
    headers: sessionA,
    body: { mailboxId: graphInboxId, action: "star" },
  });
  assert.equal(starred.status, 200);
  const removed = await call(app, {
    method: "POST",
    path: `/api/mail/messages/${encodeURIComponent(messageId)}/organize`,
    headers: sessionA,
    body: { mailboxId: graphInboxId, action: "expunge" },
  });
  assert.equal(removed.status, 400);
  assert.equal(removed.body.error, "invalid_action");

  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const bogus = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: {
        mailboxId: graphInboxId,
        to: ["finance@tenant.example"],
        subject: "Re: 季度财务报告",
        text: "无效原邮件",
        replyToMessageId: "bogus-id-xyz",
        idempotency_key: "graph-reply-bogus",
      },
    });
    assert.equal(bogus.status, 404);
    assert.equal(bogus.body.error, "not_found");

    const replyDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: {
        mailboxId: graphInboxId,
        to: ["finance@tenant.example"],
        cc: ["audit@tenant.example"],
        subject: "Re: 季度财务报告",
        text: "在原线程内回复。",
        replyToMessageId: messageId,
        attachments: [
          {
            name: "note.txt",
            contentType: "text/plain",
            contentBase64: Buffer.from("reply attachment").toString("base64"),
          },
        ],
        idempotency_key: "graph-reply-threaded-1",
      },
    });
    assert.equal(replyDraft.status, 201, JSON.stringify(replyDraft.body));
    assert.equal(replyDraft.body.replyToMessageId, messageId);
    assert.equal(replyDraft.body.inReplyTo, "<graph-msg-1@tenant.example>");
    assert.deepEqual(replyDraft.body.references, [
      "<graph-root-0@tenant.example>",
      "<graph-msg-1@tenant.example>",
    ]);

    const sendMailBefore = sendMailBodies.length;
    failReplyPatch = true;
    const failedReply = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${replyDraft.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(failedReply.status, 400);
    assert.equal(failedReply.body.error, "send_failed");
    assert.equal(deletedDraftIds.includes("graph-reply-draft-1"), true);

    const sentReply = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${replyDraft.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(sentReply.status, 200, JSON.stringify(sentReply.body));
    assert.equal(sentReply.body.sent, true);
    assert.equal(sendMailBodies.length, sendMailBefore);
    assert.equal(requestPaths.includes("POST /graph/me/messages/graph-msg-1/createReply"), true);
    assert.equal(requestPaths.includes("POST /graph/me/messages/graph-reply-draft-1/send"), true);
    const patched = replyDraftPatches.at(-1)!;
    assert.equal(patched.subject, "Re: 季度财务报告");
    assert.deepEqual(patched.toRecipients, [{ emailAddress: { address: "finance@tenant.example" } }]);
    assert.deepEqual(patched.ccRecipients, [{ emailAddress: { address: "audit@tenant.example" } }]);
    assert.equal(replyDraftAttachments.at(-1)?.name, "note.txt");
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
  closeApp(app);
});

test("GraphProvider coalesces concurrent token refreshes, spares transient 5xx/429, and OAuthStateStore persists across SQLite reopen", async () => {
  let tokenHits = 0;
  let tokenStatus = 200;
  const authLost: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/auth/token") {
      tokenHits += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (tokenStatus !== 200) {
        res.writeHead(tokenStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "server_error" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: `graph-access-${tokenHits}`, expires_in: 3600 }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ value: [{ id: "inbox", displayName: "Inbox" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const localPort = (server.address() as { port: number }).port;
  const stateDir = mkdtempSync(join(tmpdir(), "nx-oauth-state-"));
  const stateDbPath = join(stateDir, "oauth.sqlite");
  let db1: import("better-sqlite3").Database | null = null;
  let db2: import("better-sqlite3").Database | null = null;
  try {
    const concurrent = new graphModule.GraphProvider({
      connectionId: "graph-coalesce",
      address: "owner@tenant.example",
      refreshToken: "grt-1",
      clientId: "cid",
      clientSecret: "csec",
      endpoints: {
        authorizeBase: `http://127.0.0.1:${localPort}/auth`,
        graphBase: `http://127.0.0.1:${localPort}/graph`,
      },
      onAuthorizationLost: (msg) => authLost.push(msg),
    });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        (idx % 2 === 0
          ? concurrent
          : new graphModule.GraphProvider({
              connectionId: "graph-coalesce",
              address: "owner@tenant.example",
              refreshToken: "grt-1",
              clientId: "cid",
              clientSecret: "csec",
              endpoints: {
                authorizeBase: `http://127.0.0.1:${localPort}/auth`,
                graphBase: `http://127.0.0.1:${localPort}/graph`,
              },
              onAuthorizationLost: (msg) => authLost.push(msg),
            })
        ).listMailboxes(),
      ),
    );
    assert.equal(results.length, 12);
    assert.equal(tokenHits, 1);

    tokenStatus = 503;
    const transient = new graphModule.GraphProvider({
      connectionId: "graph-503",
      address: "owner@tenant.example",
      refreshToken: "grt-2",
      clientId: "cid",
      clientSecret: "csec",
      endpoints: {
        authorizeBase: `http://127.0.0.1:${localPort}/auth`,
        graphBase: `http://127.0.0.1:${localPort}/graph`,
      },
      onAuthorizationLost: (msg) => authLost.push(msg),
    });
    await assert.rejects(() => transient.listMailboxes());
    assert.equal(authLost.length, 0);

    tokenStatus = 400;
    await assert.rejects(() => transient.listMailboxes());
    assert.equal(authLost.length, 1);

    db1 = new Database(stateDbPath);
    const store1 = new graphModule.OAuthStateStore(60_000, () => 1_700_000_000_000, db1!);
    const state = store1.issue("user-a", { provider: "google", tenant: "google", client: "mobile", codeChallenge: "abc" });
    db1!.close();
    db1 = null;

    db2 = new Database(stateDbPath);
    const store2 = new graphModule.OAuthStateStore(60_000, () => 1_700_000_010_000, db2!);
    const peeked = store2.peek(state);
    assert.equal(peeked?.userId, "user-a");
    assert.equal(peeked?.codeChallenge, "abc");
    const taken = store2.takeByState(state);
    assert.equal(taken?.userId, "user-a");
    assert.equal(store2.takeByState(state), null);
  } finally {
    db1?.close();
    db2?.close();
    rmSync(stateDir, { recursive: true, force: true });
    server.close();
  }
});

test("GraphProvider handles recipient display names, preserves attachments with icalendar, retries 401 once, cleans up 4xx reply sends, maps starred/thread order, handles 404/missing contentBytes, reports too_large ClamAV scans, and avoids MailCache Inbox duplication", async () => {
  let tokenCounterLocal = 0;
  let force401Once = false;
  const force401PathsOnce = new Set<string>();
  let force401Always = false;
  let replySendStatus = 202;
  const authLostMessages: string[] = [];
  const tokenCalls: string[] = [];
  const graphCalls: Array<{ method: string; path: string; search: string; auth: string; body?: unknown }> = [];

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const rawBody = await readBody(req);
      if (url.pathname === "/auth/token") {
        tokenCalls.push(rawBody);
        tokenCounterLocal += 1;
        fakeJson(res, 200, {
          access_token: `fresh-at-${tokenCounterLocal}`,
          expires_in: 3600,
        });
        return;
      }

      const authHeader = req.headers.authorization ?? "";
      const parsedBody = rawBody ? (JSON.parse(rawBody) as unknown) : undefined;
      graphCalls.push({
        method: req.method ?? "GET",
        path: url.pathname,
        search: url.search,
        auth: authHeader,
        body: parsedBody,
      });

      if (force401Always) {
        fakeJson(res, 401, { error: "invalid_token" });
        return;
      }
      if (force401Once) {
        force401Once = false;
        fakeJson(res, 401, { error: "expired_token" });
        return;
      }
      const pathKey = `${req.method} ${url.pathname}`;
      if (force401PathsOnce.delete(pathKey)) {
        fakeJson(res, 401, { error: "expired_token" });
        return;
      }

      if (req.method === "GET" && url.pathname === "/graph/me/mailFolders") {
        fakeJson(res, 200, {
          value: [
            { id: "real-inbox-id", displayName: "Inbox" },
            { id: "real-archive-id", displayName: "Archive" },
          ],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/graph/me/mailFolders/real-inbox-id") {
        fakeJson(res, 200, { id: "real-inbox-id", displayName: "Inbox" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/graph/me/mailFolders/real-archive-id") {
        fakeJson(res, 200, { id: "real-archive-id", displayName: "Archive" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/graph/me/mailFolders/real-inbox-id/messages") {
        fakeJson(res, 200, {
          value: [
            {
              id: "g-1",
              subject: "Flagged msg",
              from: { emailAddress: { address: "a@example.test" } },
              receivedDateTime: "2026-12-01T10:00:00Z",
              isRead: false,
              flag: { flagStatus: "flagged" },
              conversationId: "conv-1",
            },
            {
              id: "g-2",
              subject: "Unflagged msg",
              from: { emailAddress: { address: "b@example.test" } },
              receivedDateTime: "2026-12-01T09:00:00Z",
              isRead: true,
              flag: { flagStatus: "notFlagged" },
            },
          ],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/graph/me/mailFolders/real-archive-id/messages") {
        fakeJson(res, 200, {
          value: [
            {
              id: "g-arch-1",
              subject: "Archived msg",
              from: { emailAddress: { address: "arch@example.test" } },
              receivedDateTime: "2026-12-01T08:00:00Z",
              isRead: true,
            },
          ],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/graph/me/messages/g-missing") {
        fakeJson(res, 404, { error: "ErrorItemNotFound" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/graph/me/messages/g-item-att") {
        fakeJson(res, 200, {
          id: "g-item-att",
          subject: "Item attachment & big file",
          from: { emailAddress: { address: "a@example.test" } },
          toRecipients: [{ emailAddress: { address: "owner@tenant.example" } }],
          receivedDateTime: "2026-12-01T10:00:00Z",
          isRead: true,
          conversationId: "conv-sort",
          flag: { flagStatus: "flagged" },
          body: { contentType: "text", content: "Body" },
          attachments: [
            { id: "att-ref", name: "linked.msg", contentType: "message/rfc822", size: 512 },
            { id: "att-huge", name: "video.mp4", contentType: "video/mp4", size: 5_000_000 },
          ],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/graph/me/messages/g-item-att/attachments/att-ref") {
        fakeJson(res, 200, {
          "@odata.type": "#microsoft.graph.itemAttachment",
          id: "att-ref",
          name: "linked.msg",
          contentType: "message/rfc822",
          size: 512,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/graph/me/messages") {
        // Return thread items out of chronological order to verify ascending sort
        fakeJson(res, 200, {
          value: [
            {
              id: "g-t2",
              subject: "Re: Thread",
              from: { emailAddress: { address: "b@example.test" } },
              receivedDateTime: "2026-12-01T12:00:00Z",
              isRead: true,
              flag: { flagStatus: "notFlagged" },
              parentFolderId: "real-inbox-id",
              conversationId: "conv-sort",
            },
            {
              id: "g-t1",
              subject: "Thread",
              from: { emailAddress: { address: "a@example.test" } },
              receivedDateTime: "2026-12-01T08:00:00Z",
              isRead: false,
              flag: { flagStatus: "flagged" },
              parentFolderId: "real-inbox-id",
              conversationId: "conv-sort",
            },
          ],
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/graph/me/sendMail") {
        res.writeHead(202).end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/graph/me/messages/g-1/createReply") {
        fakeJson(res, 201, { id: "reply-draft-99" });
        return;
      }
      if (req.method === "PATCH" && url.pathname === "/graph/me/messages/reply-draft-99") {
        fakeJson(res, 200, { id: "reply-draft-99" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/graph/me/messages/reply-draft-99/attachments") {
        fakeJson(res, 201, { id: "att-added" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/graph/me/messages/reply-draft-99/send") {
        if (replySendStatus !== 202) {
          fakeJson(res, replySendStatus, { error: "ErrorInvalidRecipients" });
          return;
        }
        res.writeHead(202).end();
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/graph/me/messages/reply-draft-99") {
        res.writeHead(204).end();
        return;
      }
      if (req.method === "PATCH" && url.pathname === "/graph/me/messages/g-1") {
        fakeJson(res, 200, { id: "g-1" });
        return;
      }
      fakeJson(res, 404, { error: "not_found" });
    })().catch(() => fakeJson(res, 500, { error: "boom" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const localPort = (server.address() as { port: number }).port;
  const provider = new graphModule.GraphProvider({
    connectionId: "gp-unit",
    address: "owner@tenant.example",
    refreshToken: "rt-unit",
    clientId: "cid",
    clientSecret: "csec",
    endpoints: {
      authorizeBase: `http://127.0.0.1:${localPort}/auth`,
      graphBase: `http://127.0.0.1:${localPort}/graph`,
    },
    onAuthorizationLost: (msg) => authLostMessages.push(msg),
  });

  try {
    // 1. defaultMailboxId removed + MailCache deduplication & no Archive leakage into All Mail
    assert.equal((provider as { defaultMailboxId?: () => string }).defaultMailboxId, undefined);
    const cache = await MailCache.open(":memory:");
    const registry = new ProviderRegistry([], false, false, [provider]);
    try {
      const boxes = await cache.listMailboxes("u-graph", registry);
      const inboxBox = boxes.find((b) => b.folderRole === "inbox")!;
      const archiveBox = boxes.find((b) => b.folderRole === "archive")!;
      assert.ok(inboxBox && archiveBox);
      await cache.search("u-graph", registry, { query: "", mailboxId: archiveBox.id });
      const allMail = await cache.search("u-graph", registry, { query: "" });
      assert.deepEqual(
        allMail.messages.map((m) => m.id),
        ["gp-unit-msg-Zy0x", "gp-unit-msg-Zy0y"],
      );
      assert.ok(allMail.messages.every((m) => m.mailboxId === inboxBox.id));
    } finally {
      cache.close();
    }

    // 2. search() selects flag,conversationId and maps starred + optional conversationId
    const inboxId = `gp-unit-${Buffer.from("real-inbox-id", "utf8").toString("base64url")}`;
    const searchRes = await provider.search("", inboxId);
    const searchCall = graphCalls.find((c) => c.path === "/graph/me/mailFolders/real-inbox-id/messages");
    assert.ok(searchCall?.search.includes("flag"));
    assert.ok(searchCall?.search.includes("conversationId"));
    assert.equal(searchRes[0].starred, true);
    assert.equal(searchRes[0].conversationId, "conv-1");
    assert.equal(searchRes[1].starred, false);
    assert.equal("conversationId" in searchRes[1], false);

    // 3. listThread() maps starred/conversationId and sorts ascending by receivedAt
    const itemMsgId = `gp-unit-msg-${Buffer.from("g-item-att", "utf8").toString("base64url")}`;
    const thread = await provider.listThread(itemMsgId, inboxId);
    assert.deepEqual(
      thread.map((m) => ({ id: m.id, receivedAt: m.receivedAt, starred: m.starred, conversationId: m.conversationId })),
      [
        {
          id: `gp-unit-msg-${Buffer.from("g-t1", "utf8").toString("base64url")}`,
          receivedAt: "2026-12-01T08:00:00Z",
          starred: true,
          conversationId: "conv-sort",
        },
        {
          id: `gp-unit-msg-${Buffer.from("g-t2", "utf8").toString("base64url")}`,
          receivedAt: "2026-12-01T12:00:00Z",
          starred: false,
          conversationId: "conv-sort",
        },
      ],
    );

    // 4. 404 returns null in read() and downloadAttachment(); missing contentBytes returns null
    const missingId = `gp-unit-msg-${Buffer.from("g-missing", "utf8").toString("base64url")}`;
    assert.equal(await provider.read(missingId, inboxId), null);
    assert.equal(await provider.downloadAttachment(missingId, inboxId, 0), null);
    assert.equal(await provider.downloadAttachment(itemMsgId, inboxId, 0), null);

    // 5. ClamAV scan reports too_large for >2MB attachments and unavailable for missing bytes when enabled
    process.env.CLAMAV_HOST = "127.0.0.1";
    process.env.CLAMAV_PORT = "3310";
    try {
      const scannedRead = await provider.read(itemMsgId, inboxId);
      assert.equal(scannedRead?.attachments?.length, 2);
      assert.deepEqual(scannedRead?.attachments?.[0].scan, { status: "unavailable", engine: "clamav" });
      assert.deepEqual(scannedRead?.attachments?.[1].scan, {
        status: "unavailable",
        engine: "clamav",
        signature: "too_large",
      });
    } finally {
      delete process.env.CLAMAV_HOST;
      delete process.env.CLAMAV_PORT;
    }

    // 6. deliverViaGraph parses recipient names, preserves attachments alongside icalendar, and retries 401 once
    const transport = provider.sendTransport();
    const callsBeforeSend = graphCalls.length;
    force401Once = true;
    await transport({
      from: "owner@tenant.example",
      to: ["Alice <alice@example.invalid>", "bob@example.invalid"],
      cc: ["Carol <carol@example.invalid>"],
      bcc: [],
      subject: "Meeting & file",
      text: "See attached",
      attachments: [
        { filename: "agenda.pdf", contentType: "application/pdf", content: Buffer.from("pdf-bytes") },
      ],
      icalendar: "BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nEND:VCALENDAR",
    });
    const sendCalls = graphCalls.slice(callsBeforeSend).filter((c) => c.path === "/graph/me/sendMail");
    assert.equal(sendCalls.length, 2);
    assert.equal(authLostMessages.length, 0);
    const sentPayload = sendCalls[1].body as {
      message: {
        toRecipients: Array<{ emailAddress: { name?: string; address: string } }>;
        ccRecipients: Array<{ emailAddress: { name?: string; address: string } }>;
        attachments: Array<{ name: string }>;
      };
    };
    assert.deepEqual(sentPayload.message.toRecipients, [
      { emailAddress: { name: "Alice", address: "alice@example.invalid" } },
      { emailAddress: { address: "bob@example.invalid" } },
    ]);
    assert.deepEqual(sentPayload.message.ccRecipients, [
      { emailAddress: { name: "Carol", address: "carol@example.invalid" } },
    ]);
    assert.deepEqual(
      sentPayload.message.attachments.map((a) => a.name),
      ["agenda.pdf", "reply.ics"],
    );

    // 7. deliverReplyViaGraph parses recipient names, retries 401 per step without duplicating createReply, and cleans up on /send 4xx
    const replyTargetId = `gp-unit-msg-${Buffer.from("g-1", "utf8").toString("base64url")}`;
    const callsBeforeReplyRetry = graphCalls.length;
    force401PathsOnce.add("PATCH /graph/me/messages/reply-draft-99");
    force401PathsOnce.add("POST /graph/me/messages/reply-draft-99/send");
    const origReplyPatch = replySendStatus;
    replySendStatus = 202;
    await transport({
      from: "owner@tenant.example",
      to: ["Alice <alice@example.invalid>"],
      cc: [],
      bcc: [],
      subject: "Re: Flagged msg",
      text: "Reply body",
      replyToMessageId: replyTargetId,
    });
    const replyCalls = graphCalls.slice(callsBeforeReplyRetry);
    assert.equal(
      replyCalls.filter((c) => c.method === "POST" && c.path === "/graph/me/messages/g-1/createReply").length,
      1,
    );
    assert.equal(
      replyCalls.filter((c) => c.method === "PATCH" && c.path === "/graph/me/messages/reply-draft-99").length,
      2,
    );
    assert.equal(
      replyCalls.filter((c) => c.method === "POST" && c.path === "/graph/me/messages/reply-draft-99/send").length,
      2,
    );
    assert.equal(authLostMessages.length, 0);
    const replyPatchCall = replyCalls.find(
      (c) => c.method === "PATCH" && c.path === "/graph/me/messages/reply-draft-99",
    );
    assert.deepEqual(
      (replyPatchCall?.body as { toRecipients: unknown[] }).toRecipients,
      [{ emailAddress: { name: "Alice", address: "alice@example.invalid" } }],
    );

    // Force 400 on /send and verify draft DELETE cleanup is called and definiteNotSent is set
    replySendStatus = 400;
    const callsBefore400Reply = graphCalls.length;
    await assert.rejects(
      () =>
        transport({
          from: "owner@tenant.example",
          to: ["alice@example.invalid"],
          cc: [],
          bcc: [],
          subject: "Re: Flagged msg",
          text: "Reply body",
          replyToMessageId: replyTargetId,
        }),
      (err: Error & { definiteNotSent?: boolean }) => err.definiteNotSent === true,
    );
    const failedReplyCalls = graphCalls.slice(callsBefore400Reply);
    assert.ok(
      failedReplyCalls.some((c) => c.method === "DELETE" && c.path === "/graph/me/messages/reply-draft-99"),
    );
    replySendStatus = origReplyPatch;

    // 8. graphWrite retries 401 once before calling onAuthorizationLost, and calls onAuthorizationLost on persistent 401
    force401Once = true;
    const callsBeforeOrganize = graphCalls.length;
    await provider.organize(replyTargetId, inboxId, "mark_read");
    const organizeCalls = graphCalls.slice(callsBeforeOrganize).filter((c) => c.path === "/graph/me/messages/g-1");
    assert.equal(organizeCalls.length, 2);
    assert.equal(authLostMessages.length, 0);

    force401Always = true;
    await assert.rejects(() => provider.organize(replyTargetId, inboxId, "mark_read"));
    assert.equal(authLostMessages.length, 1);

    await assert.rejects(
      () =>
        transport({
          from: "owner@tenant.example",
          to: ["alice@example.invalid"],
          cc: [],
          bcc: [],
          subject: "Will fail 401",
          text: "Body",
        }),
      (err: Error & { definiteNotSent?: boolean }) => err.definiteNotSent === true,
    );
    assert.equal(authLostMessages.length, 2);
  } finally {
    delete process.env.CLAMAV_HOST;
    delete process.env.CLAMAV_PORT;
    server.closeAllConnections();
    server.close();
  }
});

test("graph send uses draft + createUploadSession chunked PUT for >3MiB attachments without Authorization header", async () => {
  const calls: Array<{ method: string; url: string; auth?: string; contentRange?: string; bytes?: number }> = [];
  let uploadedBytes = 0;
  let baseUrl = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      const url = req.url ?? "";
      calls.push({
        method: req.method ?? "",
        url,
        auth: req.headers.authorization,
        contentRange: typeof req.headers["content-range"] === "string" ? req.headers["content-range"] : undefined,
        bytes: buf.length,
      });
      if (url === "/auth/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "large-att-token", expires_in: 3600 }));
        return;
      }
      if (req.method === "POST" && url === "/graph/me/messages") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "large-draft-1" }));
        return;
      }
      if (req.method === "POST" && url === "/graph/me/messages/large-draft-1/attachments/createUploadSession") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ uploadUrl: `${baseUrl}/upload-session/abc` }));
        return;
      }
      if (req.method === "PUT" && url === "/upload-session/abc") {
        uploadedBytes += buf.length;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ nextExpectedRanges: [] }));
        return;
      }
      if (req.method === "POST" && url === "/graph/me/messages/large-draft-1/send") {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const provider = new graphModule.GraphProvider({
      connectionId: "graph-large-att",
      address: "owner@tenant.example",
      refreshToken: "refresh-large-att",
      clientId: "cid",
      clientSecret: "csec",
      endpoints: {
        authorizeBase: `${baseUrl}/auth`,
        graphBase: `${baseUrl}/graph`,
      },
    });
    const bigPayload = Buffer.alloc(4 * 1024 * 1024 + 123, 0x41);
    const result = await provider.sendTransport()({
      from: "owner@tenant.example",
      to: ["Alice <alice@example.invalid>"],
      cc: [],
      bcc: [],
      subject: "Large file",
      text: "Please check the file.",
      attachments: [
        { filename: "big.bin", contentType: "application/octet-stream", content: bigPayload },
      ],
    });
    assert.match(result.providerMessageId, /^graph-sent-/);
    assert.equal(uploadedBytes, bigPayload.length);
    const putCalls = calls.filter((c) => c.method === "PUT" && c.url === "/upload-session/abc");
    assert.equal(putCalls.length, 2);
    assert.equal(putCalls[0].auth, undefined);
    assert.equal(putCalls[1].auth, undefined);
    assert.equal(putCalls[0].contentRange, `bytes 0-${3 * 1024 * 1024 - 1}/${bigPayload.length}`);
    assert.equal(putCalls[1].contentRange, `bytes ${3 * 1024 * 1024}-${bigPayload.length - 1}/${bigPayload.length}`);
    assert.ok(calls.some((c) => c.method === "POST" && c.url === "/graph/me/messages/large-draft-1/send"));
    assert.equal(calls.some((c) => c.url.includes("/sendMail")), false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

after(() => {
  for (const app of startedApps) closeApp(app);
  fakeEndpoints.closeAllConnections();
  fakeEndpoints.close();
  rmSync(directory, { recursive: true, force: true });
});

