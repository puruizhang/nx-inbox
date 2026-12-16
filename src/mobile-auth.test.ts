import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import Database from "better-sqlite3";
import type { SessionRevokedEvent } from "./accounts.js";
import {
  DRAFT_FAILURE_MESSAGES,
  REJECT_REASON_OPTIONS,
  normalizeServerBaseUrl,
  parsePlainBlocks,
  splitLinks,
  type DraftGateState,
  type DraftId,
  type MailboxId,
  type MobileSendSummary,
  type MobileSessionInfo,
  type ServerHealthPayload,
} from "./contract/index.js";
import { ImapSmtpProvider, type Mailbox, type OutgoingMail, type SmtpTransportFactory } from "./providers.js";
import { isCrossSiteMutation, resetSecurityState } from "./security.js";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-mobile-auth-"));
process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
process.env.NX_INBOX_AUDIT_PATH = join(directory, "audit.sqlite");
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_SIGNUP_MODE = "test";
process.env.NX_INBOX_CREDENTIALS_KEY = "0".repeat(64);
process.env.NX_INBOX_API_TOKEN = "reader-secret-token";
process.env.NX_INBOX_SEND_TOKEN = "send-secret-token";
process.env.NX_INBOX_PUBLIC_BASE = "/nx-inbox";
delete process.env.NX_INBOX_SEND_DRY_RUN;

const { createApp } = await import("./server.js");
const accounts = await import("./accounts.js");
const gmail = await import("./gmail-provider.js");
const graph = await import("./graph-provider.js");
await accounts.initializeAccounts();

const suffix = Buffer.from("INBOX").toString("base64url");
const boxA = `mob-a-${suffix}`;

const smtpLog: OutgoingMail[] = [];
const smtpFactory: SmtpTransportFactory = () => async (mail) => {
  smtpLog.push(mail);
  return { providerMessageId: `smtp-mobile-${smtpLog.length}` };
};

const originalListMailboxes = ImapSmtpProvider.prototype.listMailboxes;
ImapSmtpProvider.prototype.listMailboxes = async function (this: unknown): Promise<Mailbox[]> {
  const config = (this as { suppliedConfig?: { idPrefix?: string; address?: string } }).suppliedConfig;
  if (!config) return [];
  return [{
    id: `${config.idPrefix ?? "imap"}-${suffix}`,
    displayName: config.address ?? "",
    address: config.address ?? "",
    provider: "imap",
    status: "connected",
  }];
};

function encrypt(value: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 0), nonce);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function pkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

function fakeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const oauthTokenCalls: string[] = [];
const fakeOAuthServer = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  oauthTokenCalls.push(`${req.method} ${url.pathname}`);
  if (url.pathname === "/google/token") {
    fakeJson(res, 200, {
      access_token: "google-access-mobile",
      refresh_token: "google-refresh-mobile",
      scope: gmail.GMAIL_OAUTH_SCOPE,
    });
    return;
  }
  if (url.pathname === "/google/userinfo") {
    fakeJson(res, 200, { email: "mobile-user@gmail.example" });
    return;
  }
  if (url.pathname.endsWith("/token")) {
    fakeJson(res, 200, {
      access_token: "ms-access-mobile",
      refresh_token: "ms-refresh-mobile",
      scope: graph.GRAPH_OAUTH_SCOPE,
    });
    return;
  }
  if (url.pathname === "/graph/me") {
    fakeJson(res, 200, { mail: "mobile-user@outlook.example" });
    return;
  }
  fakeJson(res, 404, {});
});

await new Promise<void>((resolve) => fakeOAuthServer.listen(0, "127.0.0.1", resolve));
const oauthPort = (fakeOAuthServer.address() as { port: number }).port;

gmail.setGmailEndpointsOverride({
  authorize: `http://127.0.0.1:${oauthPort}/google/auth`,
  token: `http://127.0.0.1:${oauthPort}/google/token`,
  api: `http://127.0.0.1:${oauthPort}/google/api`,
  userinfo: `http://127.0.0.1:${oauthPort}/google/userinfo`,
});
graph.setGraphEndpointsOverride({
  authorizeBase: `http://127.0.0.1:${oauthPort}/oauth`,
  graphBase: `http://127.0.0.1:${oauthPort}/graph`,
});

process.env.GOOGLE_CLIENT_ID = "google-client";
process.env.GOOGLE_CLIENT_SECRET = "google-secret";
process.env.GOOGLE_REDIRECT_URI = "https://inbox.example/api/account/oauth/google/callback";
process.env.MS_CLIENT_ID = "ms-client";
process.env.MS_CLIENT_SECRET = "ms-secret";
process.env.MS_REDIRECT_URI = "https://inbox.example/api/account/oauth/microsoft/callback";

const runningServers: Server[] = [];

async function boot(): Promise<Server> {
  const app = await createApp({ smtpTransportFactory: smtpFactory });
  runningServers.push(app);
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  return app;
}

async function call(
  server: Server,
  init: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
    redirect?: RequestRedirect;
  },
) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server not listening");
  const response = await fetch(`http://127.0.0.1:${address.port}${init.path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    redirect: init.redirect ?? "manual",
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? (JSON.parse(text) as Record<string, any>) : {},
  };
}

function seedLegacyWebRow(token: string, userId: string): void {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at,role) VALUES (?,?,?,?,?,?)").run(
    userId,
    `${userId}@example.invalid`,
    "",
    1,
    "2026-01-01",
    "admin",
  );
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(
    sha256Hex(token),
    userId,
    Date.now() + 600_000,
  );
  db.prepare(
    "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,smtp_host,smtp_port,smtp_username) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "mob-a",
    userId,
    `${userId}@example.invalid`,
    "imap.example.invalid",
    993,
    `${userId}@example.invalid`,
    encrypt("secret"),
    "",
    "smtp.example.invalid",
    465,
    `${userId}@example.invalid`,
  );
  db.close();
}

seedLegacyWebRow("legacy-web-a", "user-legacy-a");

after(() => {
  for (const app of runningServers) app.close();
  gmail.setGmailEndpointsOverride(null);
  graph.setGraphEndpointsOverride(null);
  ImapSmtpProvider.prototype.listMailboxes = originalListMailboxes;
  fakeOAuthServer.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("PR-1 mobile contract, auth, session isolation, CSRF, pairing, and PKCE OAuth", { concurrency: 1 }, () => {
  beforeEach(() => {
    resetSecurityState();
  });

  test("shared contract helpers normalize URLs and parse plain mail blocks", () => {
    assert.equal(normalizeServerBaseUrl("https://mail.example.com/"), "https://mail.example.com");
    assert.equal(normalizeServerBaseUrl("https://mail.example.com/nx-inbox/?x=1#frag"), "https://mail.example.com/nx-inbox");
    assert.equal(normalizeServerBaseUrl("mail.example.com/nx-inbox/"), "https://mail.example.com/nx-inbox");
    assert.equal(normalizeServerBaseUrl("http://127.0.0.1:8000/"), "http://127.0.0.1:8000");
    assert.equal(normalizeServerBaseUrl("localhost:8000/nx-inbox/"), "https://localhost:8000/nx-inbox");
    assert.throws(() => normalizeServerBaseUrl(""));
    assert.throws(() => normalizeServerBaseUrl("javascript:alert(1)"));
    assert.throws(() => normalizeServerBaseUrl("ftp://example.com"));
    assert.throws(() => normalizeServerBaseUrl("https://user:pass@example.com"));

    assert.deepEqual(splitLinks("Visit https://example.com/a?b=1."), [
      { type: "text", text: "Visit " },
      { type: "link", text: "https://example.com/a?b=1", href: "https://example.com/a?b=1" },
      { type: "text", text: "." },
    ]);
    const blocks = parsePlainBlocks("Hello\n\n> Quoted line\n-- \nAlice");
    assert.equal(blocks.length, 3);
    assert.deepEqual(
      blocks.map((block) => block.kind),
      ["body", "quote", "signature"],
    );

    assert.equal(REJECT_REASON_OPTIONS.length, 5);
    assert.equal(DRAFT_FAILURE_MESSAGES.quota_exceeded, "本小时发送配额已用尽");
    const gate: DraftGateState = { kind: "sent", draftId: "d1" as DraftId, dryRun: true, sentMailboxId: "m1" as MailboxId };
    assert.equal(gate.kind, "sent");
  });

  test("/health exposes publicBase and mobileApiVersion: 1", async () => {
    const app = await boot();
    const res = await call(app, { path: "/health" });
    assert.equal(res.status, 200);
    const payload = res.body as ServerHealthPayload;
    assert.equal(payload.ok, true);
    assert.equal(payload.service, "nx-inbox");
    assert.equal(payload.version, "0.9.1");
    assert.equal(payload.publicBase, "/nx-inbox");
    assert.equal(payload.mobileApiVersion, 1);

    const prefixed = await call(app, { path: "/nx-inbox/health" });
    assert.equal(prefixed.status, 200);
    assert.equal(prefixed.body.mobileApiVersion, 1);
    app.close();
  });

  test("mobile login issues nxs_ without Set-Cookie, accesses mail/approvals/send/summary/sessions, and enforces Bearer/Cookie isolation", async () => {
    const app = await boot();
    const signup = await call(app, {
      method: "POST",
      path: "/api/auth/signup",
      body: { email: "mob1@example.test", password: "password123", terms: true },
    });
    assert.equal(signup.status, 201);
    const webCookie = signup.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(webCookie.startsWith("nx_inbox_session="));

    // Attach mailbox to user so drafts/send work
    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    const mobUser = db.prepare("SELECT id FROM users WHERE email=?").get("mob1@example.test") as { id: string };
    db.prepare(
      "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,smtp_host,smtp_port,smtp_username) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      "mob-box-1",
      mobUser.id,
      "mob1@example.test",
      "imap.example.test",
      993,
      "mob1@example.test",
      encrypt("secret"),
      "",
      "smtp.example.test",
      465,
      "mob1@example.test",
    );
    db.close();

    // Device validation checks
    const badDevice = await call(app, {
      method: "POST",
      path: "/api/auth/mobile/login",
      body: { email: "mob1@example.test", password: "password123", deviceName: "x".repeat(65), platform: "ios" },
    });
    assert.equal(badDevice.status, 400);

    const badPlatform = await call(app, {
      method: "POST",
      path: "/api/auth/mobile/login",
      body: { email: "mob1@example.test", password: "password123", deviceName: "My Phone", platform: "symbian" },
    });
    assert.equal(badPlatform.status, 400);

    const login = await call(app, {
      method: "POST",
      path: "/api/auth/mobile/login",
      body: { email: "mob1@example.test", password: "password123", deviceName: "  iPhone 16 Pro  ", platform: "ios" },
    });
    assert.equal(login.status, 200);
    assert.equal(login.headers.get("set-cookie"), null);
    assert.equal(login.headers.get("cache-control"), "no-store");
    assert.equal(login.body.ok, true);
    assert.ok(String(login.body.sessionToken).startsWith("nxs_"));
    assert.ok(String(login.body.sessionId).startsWith("sess_"));
    assert.equal(typeof login.body.expiresAt, "number");
    assert.equal(login.body.user.email, "mob1@example.test");
    const mobileToken = String(login.body.sessionToken);
    const mobileHeader = { "x-nx-session": mobileToken };

    // Works on approvals, drafts, send, mobile send-summary, and sessions
    const approvals = await call(app, { path: "/api/mail/approvals?bucket=pending", headers: mobileHeader });
    assert.equal(approvals.status, 200);

    const boxId = `mob-box-1-${suffix}`;
    const drafted = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: mobileHeader,
      body: {
        mailboxId: boxId,
        to: ["dest@example.test"],
        cc: [],
        bcc: [],
        subject: "Mobile Draft",
        text: "Clean body without placeholder",
        idempotency_key: "mob-draft-1",
      },
    });
    assert.equal(drafted.status, 201);

    // Combining X-Nx-Session + Bearer send-secret-token must never allow sending
    const mixedSend = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${drafted.body.draftId}/send`,
      headers: { ...mobileHeader, authorization: "Bearer send-secret-token" },
      body: { confirmed: true },
    });
    assert.ok(mixedSend.status === 401 || mixedSend.status === 403);

    process.env.NX_INBOX_SEND_DRY_RUN = "false";
    try {
      const sent = await call(app, {
        method: "POST",
        path: `/api/mail/drafts/${drafted.body.draftId}/send`,
        headers: mobileHeader,
        body: { confirmed: true },
      });
      assert.equal(sent.status, 200);
      assert.equal(sent.body.sent, true);

      const summary = await call(app, { path: "/api/mobile/send-summary", headers: mobileHeader });
      assert.equal(summary.status, 200);
      const summaryBody = summary.body as MobileSendSummary;
      assert.equal(summaryBody.dryRun, false);
      assert.equal(summaryBody.hourlyLimit, 20);
      assert.equal(summaryBody.hourlyUsed, 1);
      assert.equal(summaryBody.hourlyRemaining, 19);
    } finally {
      delete process.env.NX_INBOX_SEND_DRY_RUN;
    }

    const sessions = await call(app, { path: "/api/account/sessions", headers: mobileHeader });
    assert.equal(sessions.status, 200);
    const list = sessions.body.sessions as MobileSessionInfo[];
    assert.equal(list.length, 2);
    const currentMobile = list.find((s) => s.current);
    assert.ok(currentMobile);
    assert.equal(currentMobile.clientType, "mobile");
    assert.equal(currentMobile.deviceName, "iPhone 16 Pro");
    assert.equal(currentMobile.platform, "ios");
    assert.equal(JSON.stringify(sessions.body).includes("token_hash"), false);
    assert.equal(JSON.stringify(sessions.body).includes("grace_token_hash"), false);

    // Obtain an nxi_ API token
    const accessCfg = await call(app, { path: "/api/account/access-config", headers: { cookie: webCookie } });
    assert.equal(accessCfg.status, 200);
    const apiToken = String(accessCfg.body.accessToken);
    assert.ok(apiToken.startsWith("nxi_"));

    // Bearer isolation: nxi_ and static tokens rejected with 403 session_required
    for (const bearer of [apiToken, "send-secret-token", "reader-secret-token"]) {
      const authHeaders = { authorization: `Bearer ${bearer}` };
      for (const route of ["/api/mail/approvals", "/api/account/sessions", "/api/mobile/send-summary"]) {
        const resp = await call(app, { path: route, headers: authHeaders });
        assert.equal(resp.status, 403, `${route} with ${bearer}`);
        assert.equal(resp.body.error, "session_required");
      }
      // Mixing BOTH X-Nx-Session AND Bearer returns 403 session_required
      for (const route of ["/api/mail/approvals", "/api/account/sessions", "/api/mobile/send-summary"]) {
        const mixed = await call(app, {
          path: route,
          headers: { ...mobileHeader, ...authHeaders },
        });
        assert.equal(mixed.status, 403, `mixed ${route}`);
        assert.equal(mixed.body.error, "session_required");
      }
    }

    // Passing nxi_ in X-Nx-Session returns 401
    for (const route of ["/api/mail/approvals", "/api/account/sessions", "/api/mobile/send-summary"]) {
      const nxiAsMobile = await call(app, { path: route, headers: { "x-nx-session": apiToken } });
      assert.equal(nxiAsMobile.status, 401, `nxi in X-Nx-Session on ${route}`);
    }

    // Web cookie value passed in X-Nx-Session returns 401
    const rawCookieValue = webCookie.split("=")[1];
    assert.equal(
      (await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": rawCookieValue } })).status,
      401,
    );
    assert.equal(
      (await call(app, { path: "/api/account/sessions", headers: { "x-nx-session": rawCookieValue } })).status,
      401,
    );

    // Mobile nxs_ token passed in Cookie returns 401
    assert.equal(
      (await call(app, { path: "/api/mobile/send-summary", headers: { cookie: `nx_inbox_session=${mobileToken}` } })).status,
      401,
    );
    assert.equal(
      (await call(app, { path: "/api/account/sessions", headers: { cookie: `nx_inbox_session=${mobileToken}` } })).status,
      401,
    );

    // Backfilled legacy web row is also queryable via sessions
    const legacySessions = await call(app, {
      path: "/api/account/sessions",
      headers: { cookie: "nx_inbox_session=legacy-web-a" },
    });
    assert.equal(legacySessions.status, 200);
    assert.ok(String(legacySessions.body.sessions[0].sessionId).startsWith("sess_"));

    app.close();
  });

  test("X-Nx-Session CSRF guard blocks Origin and cross-site Sec-Fetch-Site even when combined with Bearer", async () => {
    const app = await boot();
    const login = await call(app, {
      method: "POST",
      path: "/api/auth/mobile/login",
      body: { email: "mob1@example.test", password: "password123", platform: "android" },
    });
    assert.equal(login.status, 200);
    const mobileToken = String(login.body.sessionToken);

    // Direct isCrossSiteMutation unit checks
    assert.equal(
      isCrossSiteMutation({
        method: "POST",
        headers: { "x-nx-session": mobileToken, origin: "https://evil.example" },
      } as unknown as IncomingMessage),
      true,
    );
    assert.equal(
      isCrossSiteMutation({
        method: "POST",
        headers: {
          "x-nx-session": mobileToken,
          authorization: "Bearer nxi_test",
          origin: "https://evil.example",
        },
      } as unknown as IncomingMessage),
      true,
    );
    assert.equal(
      isCrossSiteMutation({
        method: "POST",
        headers: {
          "x-nx-session": mobileToken,
          authorization: "Bearer nxi_test",
          "sec-fetch-site": "cross-site",
        },
      } as unknown as IncomingMessage),
      true,
    );
    assert.equal(
      isCrossSiteMutation({
        method: "POST",
        headers: { "x-nx-session": mobileToken },
      } as unknown as IncomingMessage),
      false,
    );

    // HTTP-level checks across both accountRoutes and restInner
    const csrfHeaderCases: Array<Record<string, string>> = [
      { "x-nx-session": mobileToken, origin: "https://evil.example" },
      { "x-nx-session": mobileToken, "sec-fetch-site": "cross-site" },
      { "x-nx-session": mobileToken, authorization: "Bearer reader-secret-token", origin: "https://evil.example" },
      { "x-nx-session": mobileToken, authorization: "Bearer reader-secret-token", "sec-fetch-site": "cross-site" },
    ];
    for (const csrfHeaders of csrfHeaderCases) {
      const restCsrf = await call(app, {
        method: "POST",
        path: "/api/mail/drafts",
        headers: csrfHeaders,
        body: { mailboxId: boxA, to: ["a@example.test"], subject: "x", text: "y" },
      });
      assert.equal(restCsrf.status, 403);
      assert.equal(restCsrf.body.error, "csrf_blocked");

      const accountCsrf = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/refresh",
        headers: csrfHeaders,
      });
      assert.equal(accountCsrf.status, 403);
      assert.equal(accountCsrf.body.error, "csrf_blocked");
    }

    app.close();
  });

  test("mobile refresh rotates token with 120s grace window, and revocation/logout invalidates immediately and triggers hook", async () => {
    const app = await boot();
    const revokedEvents: SessionRevokedEvent[] = [];
    const unsubscribe = accounts.registerSessionRevokedListener((event) => {
      revokedEvents.push(event);
    });

    try {
      const login = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/login",
        body: { email: "mob1@example.test", password: "password123", deviceName: "Pixel 9", platform: "android" },
      });
      assert.equal(login.status, 200);
      const token1 = String(login.body.sessionToken);
      const sessionId = String(login.body.sessionId);

      // Web cookie cannot call mobile refresh
      const webRefresh = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/refresh",
        headers: { cookie: "nx_inbox_session=legacy-web-a" },
      });
      assert.equal(webRefresh.status, 403);
      assert.equal(webRefresh.body.error, "session_required");

      const refreshed = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/refresh",
        headers: { "x-nx-session": token1 },
      });
      assert.equal(refreshed.status, 200);
      assert.equal(refreshed.body.ok, true);
      assert.equal(refreshed.body.sessionId, sessionId);
      const token2 = String(refreshed.body.sessionToken);
      assert.notEqual(token2, token1);
      assert.ok(token2.startsWith("nxs_"));

      // Both old token (grace window) and new token work immediately after rotation
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": token1 } })).status, 200);
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": token2 } })).status, 200);

      // Expired grace window rejects old token while keeping new token active
      const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
      db.prepare("UPDATE sessions SET grace_expires_at=? WHERE session_id=?").run(Date.now() - 1000, sessionId);
      db.close();
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": token1 } })).status, 401);
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": token2 } })).status, 200);

      // Another user cannot delete this session
      const foreignDel = await call(app, {
        method: "DELETE",
        path: `/api/account/sessions/${encodeURIComponent(sessionId)}`,
        headers: { cookie: "nx_inbox_session=legacy-web-a" },
      });
      assert.equal(foreignDel.status, 404);

      // Revoke session via DELETE /api/account/sessions/:sessionId -> token stops working immediately
      const del = await call(app, {
        method: "DELETE",
        path: `/api/account/sessions/${encodeURIComponent(sessionId)}`,
        headers: { "x-nx-session": token2 },
      });
      assert.equal(del.status, 200);
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": token1 } })).status, 401);
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": token2 } })).status, 401);
      assert.equal(revokedEvents.some((e) => e.sessionId === sessionId), true);

      // Test revoking right after refresh destroys BOTH grace token and active token
      const loginGrace = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/login",
        body: { email: "mob1@example.test", password: "password123", platform: "ios" },
      });
      const g1 = String(loginGrace.body.sessionToken);
      const gId = String(loginGrace.body.sessionId);
      const gRefresh = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/refresh",
        headers: { "x-nx-session": g1 },
      });
      const g2 = String(gRefresh.body.sessionToken);
      assert.equal((await call(app, { method: "DELETE", path: `/api/account/sessions/${encodeURIComponent(gId)}`, headers: { "x-nx-session": g2 } })).status, 200);
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": g1 } })).status, 401);
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": g2 } })).status, 401);

      // Test mobile logout deletes session and triggers hook
      const login2 = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/login",
        body: { email: "mob1@example.test", password: "password123", platform: "ios" },
      });
      const tokenB = String(login2.body.sessionToken);
      const sessionIdB = String(login2.body.sessionId);
      const logout = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/logout",
        headers: { "x-nx-session": tokenB },
      });
      assert.equal(logout.status, 200);
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": tokenB } })).status, 401);
      assert.equal(revokedEvents.some((e) => e.sessionId === sessionIdB), true);
    } finally {
      unsubscribe();
      app.close();
    }
  });

  test("QR pair is Web-only and pair exchange is atomic single-use", async () => {
    const app = await boot();
    const signup = await call(app, {
      method: "POST",
      path: "/api/auth/signup",
      body: { email: "pairuser@example.test", password: "password123", terms: true },
    });
    assert.equal(signup.status, 201);
    const webCookie = signup.headers.get("set-cookie")?.split(";")[0] ?? "";

    const mobLogin = await call(app, {
      method: "POST",
      path: "/api/auth/mobile/login",
      body: { email: "pairuser@example.test", password: "password123", platform: "ios" },
    });
    const mobileToken = String(mobLogin.body.sessionToken);

    // Mobile session & Bearer cannot create pairing QR
    assert.equal(
      (await call(app, { method: "POST", path: "/api/auth/mobile/pair", headers: { "x-nx-session": mobileToken } })).status,
      403,
    );
    assert.equal(
      (await call(app, { method: "POST", path: "/api/auth/mobile/pair", headers: { authorization: "Bearer reader-secret-token" } })).status,
      403,
    );

    const prevTrustProxy = process.env.NX_INBOX_TRUST_PROXY;
    let paired;
    try {
      delete process.env.NX_INBOX_TRUST_PROXY;
      const untrustedPaired = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/pair",
        headers: { cookie: webCookie, "x-forwarded-host": "evil.example.com", "x-forwarded-proto": "https" },
      });
      assert.equal(untrustedPaired.status, 201);
      const untrustedUri = new URL(String(untrustedPaired.body.uri));
      assert.match(untrustedUri.searchParams.get("server") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/nx-inbox$/);

      process.env.NX_INBOX_TRUST_PROXY = "true";
      paired = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/pair",
        headers: { cookie: webCookie, "x-forwarded-host": "inbox.example.com", "x-forwarded-proto": "https" },
      });
      assert.equal(paired.status, 201);
      assert.equal(paired.body.ok, true);
      const pairUri = new URL(String(paired.body.uri));
      assert.equal(pairUri.protocol, "nxinbox:");
      assert.equal(pairUri.hostname, "pair");
      assert.equal(pairUri.searchParams.get("server"), "https://inbox.example.com/nx-inbox");
      assert.equal(pairUri.searchParams.get("code"), paired.body.code);
    } finally {
      if (prevTrustProxy === undefined) delete process.env.NX_INBOX_TRUST_PROXY;
      else process.env.NX_INBOX_TRUST_PROXY = prevTrustProxy;
    }

    // Concurrent exchange attempts: strictly 1 succeeds, second returns 401
    const [r1, r2] = await Promise.all([
      call(app, {
        method: "POST",
        path: "/api/auth/mobile/pair/exchange",
        body: { code: paired.body.code, deviceName: "iPad", platform: "ios" },
      }),
      call(app, {
        method: "POST",
        path: "/api/auth/mobile/pair/exchange",
        body: { code: paired.body.code, deviceName: "Attacker", platform: "android" },
      }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 401]);
    const winner = r1.status === 200 ? r1 : r2;
    assert.equal(winner.headers.get("set-cookie"), null);
    assert.ok(String(winner.body.sessionToken).startsWith("nxs_"));
    assert.equal(winner.body.user.email, "pairuser@example.test");

    // Subsequent exchange returns 401
    const replay = await call(app, {
      method: "POST",
      path: "/api/auth/mobile/pair/exchange",
      body: { code: paired.body.code },
    });
    assert.equal(replay.status, 401);

    // Winner token actually works
    assert.equal(
      (await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": winner.body.sessionToken } })).status,
      200,
    );
    app.close();
  });

  test("password reset revokes all mobile sessions immediately and fires all: true hook", async () => {
    const app = await boot();
    const events: SessionRevokedEvent[] = [];
    const unsubscribe = accounts.registerSessionRevokedListener((event) => events.push(event));
    try {
      await call(app, {
        method: "POST",
        path: "/api/auth/signup",
        body: { email: "resetmob@example.test", password: "password123", terms: true },
      });
      const login = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/login",
        body: { email: "resetmob@example.test", password: "password123", platform: "ios" },
      });
      const mobileToken = String(login.body.sessionToken);
      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": mobileToken } })).status, 200);

      const forgot = await call(app, {
        method: "POST",
        path: "/api/auth/forgot",
        body: { email: "resetmob@example.test" },
      });
      assert.equal(forgot.status, 200);
      const reset = await call(app, {
        method: "POST",
        path: "/api/auth/reset",
        body: { email: "resetmob@example.test", code: forgot.body.testCode, password: "newpassword123" },
      });
      assert.equal(reset.status, 200);

      assert.equal((await call(app, { path: "/api/mobile/send-summary", headers: { "x-nx-session": mobileToken } })).status, 401);
      assert.equal(events.some((e) => e.all === true), true);
    } finally {
      unsubscribe();
      app.close();
    }
  });

  test("PKCE OAuth mobile handoff resists Android Chrome cookie hijacking, verifies PKCE & user & provider, and saves connection only on valid complete", async () => {
    const app = await boot();
    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    const clearOAuth = () => {
      db.prepare("DELETE FROM user_oauth_connections").run();
    };
    clearOAuth();

    try {
      await call(app, {
        method: "POST",
        path: "/api/auth/signup",
        body: { email: "oauth-a@example.test", password: "password123", terms: true },
      });
      await call(app, {
        method: "POST",
        path: "/api/auth/signup",
        body: { email: "oauth-b@example.test", password: "password123", terms: true },
      });
      const loginA = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/login",
        body: { email: "oauth-a@example.test", password: "password123", platform: "android" },
      });
      const loginB = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/login",
        body: { email: "oauth-b@example.test", password: "password123", platform: "android" },
      });
      const mobA = { "x-nx-session": String(loginA.body.sessionToken) };
      const mobB = { "x-nx-session": String(loginB.body.sessionToken) };

      // Invalid codeChallenge rejected
      assert.equal(
        (await call(app, {
          method: "POST",
          path: "/api/account/oauth/google/start",
          headers: mobA,
          body: { client: "mobile", codeChallenge: "short" },
        })).status,
        400,
      );

      // 1. Google mobile OAuth with Android cookie-sharing simulation (Chrome carries legacy-web-a cookie!)
      const pkceGoogle = pkcePair();
      const startGoogle = await call(app, {
        method: "POST",
        path: "/api/account/oauth/google/start",
        headers: mobA,
        body: { client: "mobile", codeChallenge: pkceGoogle.codeChallenge },
      });
      assert.equal(startGoogle.status, 200);
      const googleState = new URL(String(startGoogle.body.authorizeUrl)).searchParams.get("state") ?? "";
      assert.ok(googleState);

      const tokenCallsBeforeCallback = oauthTokenCalls.length;
      const callbackGoogle = await call(app, {
        path: `/api/account/oauth/google/callback?code=google-auth-code&state=${encodeURIComponent(googleState)}`,
        headers: { cookie: "nx_inbox_session=legacy-web-a" },
      });
      assert.equal(callbackGoogle.status, 302);
      assert.equal(callbackGoogle.headers.get("referrer-policy"), "no-referrer");
      assert.equal(callbackGoogle.headers.get("cache-control"), "no-store");
      const redirectUrl = new URL(callbackGoogle.headers.get("location") ?? "");
      assert.equal(redirectUrl.protocol, "nxinbox:");
      assert.equal(redirectUrl.hostname, "oauth-complete");
      assert.equal(redirectUrl.searchParams.get("oauth"), "handoff");
      assert.equal(redirectUrl.searchParams.get("provider"), "google");
      const handoffGoogle = redirectUrl.searchParams.get("handoff") ?? "";
      assert.ok(handoffGoogle);
      // Callback MUST NOT exchange token or save connection yet
      assert.equal(oauthTokenCalls.length, tokenCallsBeforeCallback);
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM user_oauth_connections").get() as { count: number }).count, 0);

      // Missing code in mobile callback redirects failed without touching web cookie
      const pkceFail = pkcePair();
      const startFail = await call(app, {
        method: "POST",
        path: "/api/account/oauth/google/start",
        headers: mobA,
        body: { client: "mobile", codeChallenge: pkceFail.codeChallenge },
      });
      const failState = new URL(String(startFail.body.authorizeUrl)).searchParams.get("state") ?? "";
      const callbackFail = await call(app, {
        path: `/api/account/oauth/google/callback?error=access_denied&state=${encodeURIComponent(failState)}`,
        headers: { cookie: "nx_inbox_session=legacy-web-a" },
      });
      assert.equal(callbackFail.status, 302);
      assert.equal(callbackFail.headers.get("location"), "nxinbox://oauth-complete?oauth=failed&provider=google");

      // Wrong codeVerifier -> 403 and zero connections saved (also consumes handoff)
      const wrongVerifierRes = await call(app, {
        method: "POST",
        path: "/api/account/oauth/google/complete",
        headers: mobA,
        body: { handoff: handoffGoogle, codeVerifier: "wrong-verifier-value" },
      });
      assert.equal(wrongVerifierRes.status, 403);
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM user_oauth_connections").get() as { count: number }).count, 0);

      // Replaying consumed handoff -> 403
      const replayHandoff = await call(app, {
        method: "POST",
        path: "/api/account/oauth/google/complete",
        headers: mobA,
        body: { handoff: handoffGoogle, codeVerifier: pkceGoogle.codeVerifier },
      });
      assert.equal(replayHandoff.status, 403);

      // Wrong user (mobB) completing user A's handoff -> 403, zero connections saved
      const pkceUserCheck = pkcePair();
      const startA2 = await call(app, {
        method: "POST",
        path: "/api/account/oauth/google/start",
        headers: mobA,
        body: { client: "mobile", codeChallenge: pkceUserCheck.codeChallenge },
      });
      const stateA2 = new URL(String(startA2.body.authorizeUrl)).searchParams.get("state") ?? "";
      const cbA2 = await call(app, {
        path: `/api/account/oauth/google/callback?code=google-code-2&state=${encodeURIComponent(stateA2)}`,
      });
      const handoffA2 = new URL(cbA2.headers.get("location") ?? "").searchParams.get("handoff") ?? "";
      const wrongUserComplete = await call(app, {
        method: "POST",
        path: "/api/account/oauth/google/complete",
        headers: mobB,
        body: { handoff: handoffA2, codeVerifier: pkceUserCheck.codeVerifier },
      });
      assert.equal(wrongUserComplete.status, 403);
      assert.equal((db.prepare("SELECT COUNT(*) AS count FROM user_oauth_connections").get() as { count: number }).count, 0);

      // Valid Google complete succeeds and stores connection
      const pkceGoogleOk = pkcePair();
      const startGoogleOk = await call(app, {
        method: "POST",
        path: "/api/account/oauth/google/start",
        headers: mobA,
        body: { client: "mobile", codeChallenge: pkceGoogleOk.codeChallenge },
      });
      const stateGoogleOk = new URL(String(startGoogleOk.body.authorizeUrl)).searchParams.get("state") ?? "";
      const cbGoogleOk = await call(app, {
        path: `/api/account/oauth/google/callback?code=google-code-ok&state=${encodeURIComponent(stateGoogleOk)}`,
        headers: { cookie: "nx_inbox_session=legacy-web-a" },
      });
      const handoffGoogleOk = new URL(cbGoogleOk.headers.get("location") ?? "").searchParams.get("handoff") ?? "";
      const completedGoogle = await call(app, {
        method: "POST",
        path: "/api/account/oauth/google/complete",
        headers: mobA,
        body: { handoff: handoffGoogleOk, codeVerifier: pkceGoogleOk.codeVerifier },
      });
      assert.equal(completedGoogle.status, 200);
      assert.deepEqual(completedGoogle.body, {
        ok: true,
        provider: "google",
        address: "mobile-user@gmail.example",
        status: "connected",
      });

      // 2. Outlook mobile OAuth: provider mismatch rejected (403), then valid outlook complete succeeds
      const pkceOutlook = pkcePair();
      const startOutlook = await call(app, {
        method: "POST",
        path: "/api/account/oauth/outlook/start",
        headers: mobA,
        body: { client: "mobile", codeChallenge: pkceOutlook.codeChallenge },
      });
      assert.equal(startOutlook.status, 200);
      const outlookState = new URL(String(startOutlook.body.authorizeUrl)).searchParams.get("state") ?? "";
      const cbOutlook = await call(app, {
        path: `/api/account/oauth/microsoft/callback?code=outlook-code&state=${encodeURIComponent(outlookState)}`,
        headers: { cookie: "nx_inbox_session=legacy-web-a" },
      });
      assert.equal(cbOutlook.status, 302);
      const outlookRedirect = new URL(cbOutlook.headers.get("location") ?? "");
      assert.equal(outlookRedirect.searchParams.get("provider"), "outlook");
      const handoffOutlook = outlookRedirect.searchParams.get("handoff") ?? "";

      // Trying to complete an outlook handoff on /microsoft/complete fails with 403
      const mismatchProvider = await call(app, {
        method: "POST",
        path: "/api/account/oauth/microsoft/complete",
        headers: mobA,
        body: { handoff: handoffOutlook, codeVerifier: pkceOutlook.codeVerifier },
      });
      assert.equal(mismatchProvider.status, 403);

      // Fresh outlook flow completed on /outlook/complete succeeds
      const pkceOutlookOk = pkcePair();
      const startOutlookOk = await call(app, {
        method: "POST",
        path: "/api/account/oauth/outlook/start",
        headers: mobA,
        body: { client: "mobile", codeChallenge: pkceOutlookOk.codeChallenge },
      });
      const outlookStateOk = new URL(String(startOutlookOk.body.authorizeUrl)).searchParams.get("state") ?? "";
      const cbOutlookOk = await call(app, {
        path: `/api/account/oauth/microsoft/callback?code=outlook-code-ok&state=${encodeURIComponent(outlookStateOk)}`,
      });
      const handoffOutlookOk = new URL(cbOutlookOk.headers.get("location") ?? "").searchParams.get("handoff") ?? "";
      const completedOutlook = await call(app, {
        method: "POST",
        path: "/api/account/oauth/outlook/complete",
        headers: mobA,
        body: { handoff: handoffOutlookOk, codeVerifier: pkceOutlookOk.codeVerifier },
      });
      assert.equal(completedOutlook.status, 200);
      assert.deepEqual(completedOutlook.body, {
        ok: true,
        provider: "outlook",
        address: "mobile-user@outlook.example",
        status: "connected",
      });

      const savedRows = db.prepare("SELECT provider, address, tenant FROM user_oauth_connections ORDER BY provider").all() as Array<{
        provider: string;
        address: string;
        tenant: string;
      }>;
      assert.deepEqual(savedRows, [
        { provider: "google", address: "mobile-user@gmail.example", tenant: "google" },
        { provider: "microsoft", address: "mobile-user@outlook.example", tenant: "consumers" },
      ]);

      // 3. Web OAuth flow continues to work unchanged
      const webStart = await call(app, {
        path: "/api/account/oauth/google/start",
        headers: { cookie: "nx_inbox_session=legacy-web-a" },
      });
      assert.equal(webStart.status, 200);
      const webState = new URL(String(webStart.body.authorizeUrl)).searchParams.get("state") ?? "";
      const webCb = await call(app, {
        path: `/api/account/oauth/google/callback?code=web-code&state=${encodeURIComponent(webState)}`,
        headers: { cookie: "nx_inbox_session=legacy-web-a" },
      });
      assert.equal(webCb.status, 302);
      assert.match(webCb.headers.get("location") ?? "", /^\/nx-inbox\/onboarding\/connect\?oauth=connected&provider=google$/);
    } finally {
      db.close();
      app.close();
    }
  });
});
