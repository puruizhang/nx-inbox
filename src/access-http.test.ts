import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import Database from "better-sqlite3";
import { ImapSmtpProvider, ProviderRegistry, type Mailbox, type OutgoingMail, type SmtpTransportFactory } from "./providers.js";
import { GmailApiProvider } from "./gmail-provider.js";
import { GraphProvider } from "./graph-provider.js";
import { ClaimStore } from "./claims.js";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-access-"));
process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
process.env.NX_INBOX_AUDIT_PATH = join(directory, "audit.sqlite");
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_CREDENTIALS_KEY = "0".repeat(64);
process.env.NX_INBOX_API_TOKEN = "reader-secret-token";
process.env.NX_INBOX_SEND_TOKEN = "send-secret-token";
delete process.env.NX_INBOX_SEND_DRY_RUN;

const { createApp } = await import("./server.js");
const accounts = await import("./accounts.js");
await accounts.initializeAccounts();

const suffix = Buffer.from("INBOX").toString("base64url");
const boxA = `a-one-${suffix}`;
const boxSend = `a-two-${suffix}`;

const smtpLog: OutgoingMail[] = [];
const smtpFactory: SmtpTransportFactory = () => async (mail) => {
  smtpLog.push(mail);
  return { providerMessageId: `smtp-${smtpLog.length}` };
};

const patchable = ImapSmtpProvider.prototype as unknown as {
  listMailboxes: (this: unknown) => Promise<Mailbox[]>;
};
patchable.listMailboxes = async function (this: unknown): Promise<Mailbox[]> {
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
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

function seed(): void {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at,role) VALUES (?,?,?,?,?,?)").run("user-a", "a@example.invalid", "", 1, "2026-01-01", "admin");
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at,role) VALUES (?,?,?,?,?,?)").run("user-b", "b@example.invalid", "", 1, "2026-01-02", "approver");
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash("session-a"), "user-a", Date.now() + 600000);
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash("session-b"), "user-b", Date.now() + 600000);
  const insert = db.prepare(
    "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,smtp_host,smtp_port,smtp_username) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  );
  insert.run("a-one", "user-a", "a@example.invalid", "imap.example.invalid", 993, "a@example.invalid", encrypt("secret"), "", null, null, null);
  insert.run("a-two", "user-a", "a@example.test", "imap2.example.test", 993, "a@example.test", encrypt("secret"), "", "smtp.example.test", 465, "a@example.test");
  db.close();
}
seed();

const sessionA = { cookie: "nx_inbox_session=session-a" };
const sessionB = { cookie: "nx_inbox_session=session-b" };
const running: Server[] = [];
after(() => {
  for (const app of running) app.close();
});

async function boot(): Promise<Server> {
  const app = await createApp({ smtpTransportFactory: smtpFactory });
  running.push(app);
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  return app;
}

async function call(server: Server, init: { method?: string; path: string; headers?: Record<string, string>; body?: unknown }) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("not listening");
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

function draftBody(mailboxId: string, key: string, extra: Record<string, unknown> = {}) {
  return {
    mailboxId,
    to: ["alice@example.invalid"],
    cc: [],
    bcc: [],
    subject: "审批主题",
    text: "审批正文没有占位符",
    idempotency_key: key,
    ...extra,
  };
}

describe("access http", { concurrency: 1 }, () => {
test("OAuth-only accounts can manage their connections and bind named tokens", async () => {
  const app = await boot();
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const headers = { cookie: "nx_inbox_session=session-oauth" };
  try {
    db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at) VALUES ('oauth-owner','oauth@example.test','',1,'')").run();
    db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash("session-oauth"), "oauth-owner", Date.now() + 600000);
    for (const provider of ["google", "microsoft"]) {
      const id = `oauth-only-${provider}`;
      db.prepare("INSERT INTO user_oauth_connections (id,user_id,provider,address,refresh_token_cipher,scope,status,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,'connected',1,'','')")
        .run(id, "oauth-owner", provider, "oauth@example.test", encrypt("refresh"), "");
      const status = await call(app, { path: "/api/auth/status", headers });
      assert.equal(status.body.user.hasMailboxes, true);
      const list = await call(app, { path: "/api/account/mailboxes", headers });
      assert.deepEqual(list.body.mailboxes, []);
      assert.equal(list.body.oauth[0].id, id);
      for (const profile of ["readonly", "draft", "organize"]) {
        const token = await call(app, { method: "POST", path: "/api/account/access-tokens", headers, body: { name: `${provider}-${profile}`, profile, mailboxIds: [id] } });
        assert.equal(token.status, 201, JSON.stringify(token.body));
        assert.deepEqual(token.body.mailboxIds, [id]);
        const identity = accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${token.body.secret}` } } as import("node:http").IncomingMessage);
        assert.ok(identity);
        assert.deepEqual(identity.boundMailboxIds, [id]);
        assert.equal(identity.scopes.has("send"), false);
      }
      const foreign = await call(app, { method: "POST", path: "/api/account/access-tokens", headers: sessionB, body: { name: "foreign", profile: "readonly", mailboxIds: [id] } });
      assert.equal(foreign.status, 403);
      assert.equal((await call(app, { method: "DELETE", path: `/api/account/mailboxes/${id}`, headers: sessionB })).status, 404);
      assert.equal((await call(app, { method: "POST", path: `/api/account/mailboxes/${id}/state`, headers: sessionB, body: { enabled: false } })).status, 404);
      assert.equal((await call(app, { method: "POST", path: `/api/account/mailboxes/${id}/state`, headers, body: { enabled: "false" } })).status, 400);
      for (const enabled of [false, true]) {
        const updated = await call(app, { method: "POST", path: `/api/account/mailboxes/${id}/state`, headers, body: { enabled } });
        assert.equal(updated.status, 200);
        const expectedStatus = enabled ? "connected" : "disabled";
        assert.deepEqual(updated.body, { ok: true, enabled, status: expectedStatus });
        const listed = await call(app, { path: "/api/account/mailboxes", headers });
        assert.equal(listed.body.oauth[0].enabled, enabled);
        assert.equal(listed.body.oauth[0].status, expectedStatus);
        assert.equal((await call(app, { path: "/api/auth/status", headers })).body.user.hasMailboxes, true);
        assert.deepEqual(db.prepare("SELECT enabled,status FROM user_oauth_connections WHERE id=?").get(id), { enabled: Number(enabled), status: expectedStatus });
      }
      assert.equal((await call(app, { method: "DELETE", path: `/api/account/mailboxes/${id}`, headers })).status, 200);
      assert.deepEqual((await call(app, { path: "/api/account/mailboxes", headers })).body.oauth, []);
      assert.equal((await call(app, { path: "/api/auth/status", headers })).body.user.hasMailboxes, false);
      assert.equal(db.prepare("SELECT id FROM user_oauth_connections WHERE id=?").get(id), undefined);
      assert.equal((await call(app, { method: "POST", path: "/api/account/access-tokens", headers, body: { name: "revoked", profile: "readonly", mailboxIds: [id] } })).status, 400);
    }
  } finally {
    db.prepare("DELETE FROM access_tokens WHERE user_id='oauth-owner'").run();
    db.prepare("DELETE FROM user_oauth_connections WHERE user_id='oauth-owner'").run();
    db.prepare("DELETE FROM sessions WHERE user_id='oauth-owner'").run();
    db.prepare("DELETE FROM users WHERE id='oauth-owner'").run();
    db.close(); app.close();
  }
});

test("Gmail and Graph organize require the real authorized connection and never fall back to a user provider by kind", async () => {
  const env = { GOOGLE_CLIENT_ID: "test", GOOGLE_CLIENT_SECRET: "test", GOOGLE_REDIRECT_URI: "http://localhost/callback", MS_CLIENT_ID: "test", MS_CLIENT_SECRET: "test", MS_REDIRECT_URI: "http://localhost/callback" };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const originalGmail = GmailApiProvider.prototype.organize;
  const originalGraph = GraphProvider.prototype.organize;
  let upstreamCalls = 0;
  GmailApiProvider.prototype.organize = async () => { upstreamCalls += 1; };
  GraphProvider.prototype.organize = async () => { upstreamCalls += 1; };
  const app = await boot();
  try {
    for (const [kind, connectionId, provider] of [["gmail", "user-gmail-read", "google"], ["outlook", "user-graph-read", "microsoft"]]) {
      db.prepare("INSERT INTO user_oauth_connections (id,user_id,provider,address,refresh_token_cipher,scope,status,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,'connected',1,'','')")
        .run(connectionId, "user-a", provider, "owner@example.test", encrypt("refresh"), "");
      db.prepare("INSERT INTO mailbox_grants (user_id,mailbox_id,level) VALUES (?,?,?)").run("user-b", connectionId, "read");
      const messageId = `${connectionId}-msg-YWJj`;
      const mailboxId = `${connectionId}-SU5CT1g`;
      const registry = accounts.accountProviders({ headers: {} } as import("node:http").IncomingMessage, new ProviderRegistry([], false, false), "user-b");
      assert.equal(registry.findProviderForMailbox(kind), undefined);
      assert.equal(registry.findProviderForMailbox(`${kind}-primary`), undefined);
      assert.ok(registry.findProviderForMailbox(mailboxId));
      for (const source of [kind, `${kind}-primary`, mailboxId, boxSend]) {
        const denied = await call(app, { method: "POST", path: `/api/mail/messages/${messageId}/organize`, headers: sessionB, body: { mailboxId: source, action: "archive" } });
        assert.equal(denied.status, 403, JSON.stringify(denied.body));
        assert.equal(denied.body.error, "mailbox_forbidden");
      }
      const deniedMove = await call(app, { method: "POST", path: `/api/mail/messages/${messageId}/organize`, headers: sessionA, body: { mailboxId, action: "move", destinationMailboxId: boxSend } });
      assert.equal(deniedMove.status, 403);
      assert.equal(upstreamCalls, provider === "google" ? 0 : 1);
      const allowed = await call(app, { method: "POST", path: `/api/mail/messages/${messageId}/organize`, headers: sessionA, body: { mailboxId, action: "archive" } });
      assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    }
    assert.equal(upstreamCalls, 2);
    delete process.env.GOOGLE_CLIENT_ID;
    const missingProvider = await call(app, { method: "POST", path: "/api/mail/messages/user-gmail-read-msg-YWJj/organize", headers: sessionA, body: { mailboxId: "user-gmail-read-SU5CT1g", action: "archive" } });
    assert.equal(missingProvider.status, 403);
    assert.equal(upstreamCalls, 2);
  } finally {
    GmailApiProvider.prototype.organize = originalGmail;
    GraphProvider.prototype.organize = originalGraph;
    db.prepare("DELETE FROM mailbox_grants WHERE mailbox_id IN ('user-gmail-read','user-graph-read')").run();
    db.prepare("DELETE FROM user_oauth_connections WHERE id IN ('user-gmail-read','user-graph-read')").run();
    db.close(); app.close();
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("named tokens isolate drafts, audit and claims by bound connection and cannot approve across people", async () => {
  const app = await boot();
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  try {
    for (const id of ["m-one", "m-two"]) {
      db.prepare("INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at) VALUES (?,?,?,?,?,?,?,'')")
        .run(id, "user-a", "owner@example.test", "imap.example.test", 993, "owner@example.test", encrypt("secret"));
    }
    const created = await call(app, { method: "POST", path: "/api/account/access-tokens", headers: sessionA, body: { name: "bound-drafts", profile: "draft", mailboxIds: ["m-one"] } });
    assert.equal(created.status, 201);
    const headers = { authorization: `Bearer ${created.body.secret}` };
    const draftIds: string[] = [];
    for (const id of ["m-one", "m-two"]) {
      const draft = await call(app, { method: "POST", path: "/api/mail/drafts", headers: sessionA, body: draftBody(`${id}-${suffix}`, `bound-${id}`) });
      assert.equal(draft.status, 201);
      draftIds.push(draft.body.draftId);
    }
    const [allowedId, deniedId] = draftIds;
    for (const [method, path, body] of [
      ["GET", `/api/mail/drafts/${deniedId}`, undefined],
      ["POST", `/api/mail/drafts/${deniedId}/reject`, {}],
      ["POST", `/api/mail/drafts/${deniedId}/send`, { confirmed: true }],
    ] as const) {
      const denied = await call(app, { method, path, headers, body });
      assert.equal(denied.status, 404, JSON.stringify(denied.body));
      assert.equal(denied.body.error, "not_found");
    }
    const mcp = (name: string, args: Record<string, unknown>) => call(app, { method: "POST", path: "/mcp", headers, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
    const deniedMcp = await mcp("get_draft", { draftId: deniedId });
    assert.match(deniedMcp.body.error.message, /^not_found:/);
    const allowedMcp = await mcp("get_draft", { draftId: allowedId });
    assert.ok(allowedMcp.body.result);
    assert.equal((await call(app, { path: `/api/mail/drafts/${allowedId}`, headers })).status, 200);
    const listed = await call(app, { path: "/api/mail/drafts", headers });
    assert.deepEqual(listed.body.drafts.map((draft: { id: string }) => draft.id), [allowedId]);
    for (const bucket of ["pending", "mine", "rejected"]) {
      const approvals = await call(app, { path: `/api/mail/approvals?bucket=${bucket}`, headers });
      assert.equal(approvals.status, 403);
      assert.equal(approvals.body.error, "session_required");
    }
    const audit = await call(app, { path: "/api/audit", headers });
    assert.ok(audit.body.records.length > 0);
    assert.ok(audit.body.records.every((record: { mailboxId: string }) => record.mailboxId === `m-one-${suffix}`));
    const claims = await ClaimStore.open(process.env.NX_INBOX_AUTH_PATH!);
    assert.ok(claims);
    const leased = claims.claim({ actor: "user-a", consumer: "worker", candidates: ["m-one", "m-two"].map((id) => ({ messageId: `${id}-msg-1`, mailboxId: `${id}-${suffix}` })), now: new Date(), leaseMs: 60000, limit: 2 });
    const deniedClaim = await call(app, { method: "POST", path: `/api/mail/claims/${leased[1].claimId}/complete`, headers, body: { consumer: "worker" } });
    assert.equal(deniedClaim.status, 404);
    assert.equal(deniedClaim.body.error, "not_found");
    assert.match((await mcp("complete_claim", { claimId: leased[1].claimId, consumer: "worker" })).body.error.message, /^not_found:/);
    assert.equal((db.prepare("SELECT status FROM message_claims WHERE id=?").get(leased[1].claimId) as { status: string }).status, "leased");
    assert.ok((await mcp("complete_claim", { claimId: leased[0].claimId, consumer: "worker" })).body.result);
    assert.equal((await call(app, { method: "POST", path: `/api/mail/claims/${leased[1].claimId}/complete`, headers: sessionA, body: { consumer: "worker" } })).status, 200);

    db.prepare("INSERT INTO mailbox_grants (user_id,mailbox_id,level) VALUES ('user-b','m-one','confirm')").run();
    const tokenB = await call(app, { method: "POST", path: "/api/account/access-tokens", headers: sessionB, body: { name: "approver-token", profile: "draft", mailboxIds: ["m-one"] } });
    assert.equal(tokenB.status, 201);
    const reject = { method: "POST", path: `/api/mail/drafts/${allowedId}/reject`, body: { reason: "wrong_recipient" } };
    const rejectedBearer = await call(app, { ...reject, headers: { authorization: `Bearer ${tokenB.body.secret}` } });
    assert.equal(rejectedBearer.status, 403);
    assert.equal(rejectedBearer.body.error, "session_required");
    assert.equal((await call(app, { ...reject, headers: sessionB })).status, 200);
    for (const mailboxId of ["m-one", `m-one-${suffix}`]) assert.equal(accounts.mailboxIsBound({ boundMailboxIds: ["m-one"] }, mailboxId), true);
    assert.equal(accounts.mailboxIsBound({ boundMailboxIds: [] }, "m-one"), false);
    assert.equal(accounts.mailboxIsBound({ boundMailboxIds: ["m-one"] }, "m-two"), false);
  } finally { db.close(); app.close(); }
});

test("shared mailbox quota is enforced and displayed across both members", async () => {
  const app = await boot();
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const before = smtpLog.length;
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    db.prepare("INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,smtp_host,smtp_port,smtp_username) VALUES ('q-shared','user-a','shared@example.test','imap.example.test',993,'shared@example.test',?,'','smtp.example.test',465,'shared@example.test')").run(encrypt("secret"));
    db.prepare("INSERT INTO mailbox_grants (user_id,mailbox_id,level) VALUES ('user-b','q-shared','confirm')").run();
    db.prepare("INSERT INTO mailbox_quotas (mailbox_id,hourly_limit) VALUES ('q-shared',1)").run();
    const ids: string[] = [];
    for (const [index, headers] of [sessionA, sessionB].entries()) {
      const created = await call(app, { method: "POST", path: "/api/mail/drafts", headers, body: draftBody(`q-shared-${suffix}`, `shared-${index}`, { subject: `Shared ${index}` }) });
      assert.equal(created.status, 201);
      ids.push(created.body.draftId);
    }
    const results = await Promise.all([sessionA, sessionB].map((headers, index) => call(app, { method: "POST", path: `/api/mail/drafts/${ids[index]}/send`, headers, body: { confirmed: true } })));
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 429]);
    assert.equal(results.find((result) => result.status === 429)?.body.error, "quota_exceeded");
    assert.equal(smtpLog.length - before, 1);
    const adminPolicy = await call(app, { path: "/api/account/send-policy", headers: sessionA });
    assert.equal(adminPolicy.status, 200);
    assert.equal(adminPolicy.body.connections.find((connection: { mailboxId: string }) => connection.mailboxId === "q-shared").hourlyUsed, 1);
    const memberPolicy = await call(app, { path: "/api/account/send-policy", headers: sessionB });
    assert.equal(memberPolicy.status, 403);
    assert.equal(memberPolicy.body.error, "admin_required");
    for (const [index, headers] of [sessionA, sessionB].entries()) {
      const draft = await call(app, { path: `/api/mail/drafts/${ids[index]}`, headers });
      assert.deepEqual(draft.body.quota, { limit: 1, used: 1, remaining: 0 });
    }
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    db.close(); app.close();
  }
});

test("send policy is queryable, overridable per connection, and allowlist rejects before submit", async () => {
  const app = await boot();
  const before = smtpLog.length;
  const policy = await call(app, { path: "/api/account/send-policy", headers: sessionA });
  assert.equal(policy.status, 200);
  assert.equal(typeof policy.body.hourlyUsed, "number");
  assert.equal(policy.body.hourlyLimit, 20);
  assert.equal(policy.body.dryRun, true);
  assert.equal(policy.body.canEdit, true);
  const saved = await call(app, {
    method: "POST",
    path: "/api/account/send-policy",
    headers: sessionA,
    body: {
      dryRun: false,
      instanceAllowlist: { enabled: false, addresses: [] },
      connections: [
        { mailboxId: "a-one", hourlyLimit: null, allowlistEnabled: false, allowlist: [] },
        { mailboxId: "a-two", hourlyLimit: 1, allowlistEnabled: true, allowlist: ["kept@example.test"] },
      ],
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.dryRun, false);
  assert.equal(saved.body.dryRunOverridden, true);
  const member = await call(app, {
    method: "POST",
    path: "/api/account/send-policy",
    headers: sessionB,
    body: saved.body,
  });
  assert.equal(member.status, 403);

  const blocked = await call(app, {
    method: "POST",
    path: "/api/mail/drafts",
    headers: sessionA,
    body: draftBody(boxSend, "allow-1"),
  });
  assert.equal(blocked.status, 201);
  const rejected = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${blocked.body.draftId}/send`,
    headers: sessionA,
    body: { confirmed: true },
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, "recipient_not_allowlisted");
  assert.equal(smtpLog.length, before);

  const once = await call(app, {
    method: "POST",
    path: `/api/mail/drafts/${blocked.body.draftId}/send`,
    headers: sessionA,
    body: { confirmed: true, dryRun: true },
  });
  assert.equal(once.status, 400);
  assert.equal(once.body.error, "recipient_not_allowlisted");

  await call(app, {
    method: "POST",
    path: "/api/account/send-policy",
    headers: sessionA,
    body: {
      dryRun: null,
      instanceAllowlist: { enabled: false, addresses: [] },
      connections: [
        { mailboxId: "a-one", hourlyLimit: null, allowlistEnabled: false, allowlist: [] },
        { mailboxId: "a-two", hourlyLimit: 0, allowlistEnabled: false, allowlist: [] },
      ],
    },
  });
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  try {
    const quotaDraft = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: draftBody(boxSend, "quota-1"),
    });
    const quota = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${quotaDraft.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true },
    });
    assert.equal(quota.status, 429);
    assert.equal(quota.body.error, "quota_exceeded");
    const dry = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${quotaDraft.body.draftId}/send`,
      headers: sessionA,
      body: { confirmed: true, dryRun: true },
    });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.dryRun, true);
    assert.equal(dry.body.sent, false);
    const still = await call(app, { path: "/api/account/send-policy", headers: sessionA });
    assert.equal(still.body.dryRun, false);
    assert.equal(smtpLog.length, before);
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
  }
  app.close();
});

test("held-send lets a different approver submit once and reject with a reason code", async () => {
  process.env.NX_INBOX_SEND_DRY_RUN = "false";
  const app = await boot();
  try {
    const cleared = await call(app, {
      method: "POST",
      path: "/api/account/send-policy",
      headers: sessionA,
      body: {
        dryRun: null,
        instanceAllowlist: { enabled: false, addresses: [] },
        connections: [
          { mailboxId: "a-one", hourlyLimit: null, allowlistEnabled: false, allowlist: [] },
          { mailboxId: "a-two", hourlyLimit: null, allowlistEnabled: false, allowlist: [] },
        ],
      },
    });
    assert.equal(cleared.status, 200);
    const created = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: draftBody(boxSend, "held-1"),
    });
    assert.equal(created.status, 201);
    const draftId = created.body.draftId as string;
    const hidden = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionB });
    assert.equal(hidden.status, 404);
    const denied = await call(app, {
      method: "POST",
      path: "/api/account/grants",
      headers: sessionB,
      body: { userId: "user-b", mailboxId: "a-two", level: "confirm" },
    });
    assert.equal(denied.status, 403);
    const granted = await call(app, {
      method: "POST",
      path: "/api/account/grants",
      headers: sessionA,
      body: { userId: "user-b", mailboxId: "a-two", level: "confirm" },
    });
    assert.equal(granted.status, 200);
    const ownerCell = await call(app, {
      method: "POST",
      path: "/api/account/grants",
      headers: sessionA,
      body: { userId: "user-a", mailboxId: "a-two", level: "read" },
    });
    assert.equal(ownerCell.status, 400);
    const matrix = await call(app, { path: "/api/account/members", headers: sessionA });
    assert.equal(matrix.body.members.find((member: { id: string }) => member.id === "user-b").role, "approver");
    assert.equal(
      matrix.body.grants.some((grant: { userId: string; level: string }) => grant.userId === "user-b" && grant.level === "confirm"),
      true,
    );
    assert.equal(JSON.stringify(matrix.body).includes("代发"), false);

    const pending = await call(app, { path: "/api/mail/approvals?bucket=pending", headers: sessionB });
    assert.equal(pending.body.drafts.some((draft: { id: string }) => draft.id === draftId), true);
    const mine = await call(app, { path: "/api/mail/approvals?bucket=mine", headers: sessionA });
    assert.equal(mine.body.drafts.some((draft: { id: string }) => draft.id === draftId), true);

    const noReason = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/reject`,
      headers: sessionB,
      body: {},
    });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.error, "reason_required");

    const before = smtpLog.length;
    const approved = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionB,
      body: { confirmed: true },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.sent, true);
    assert.equal(smtpLog.length - before, 1);
    const again = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${draftId}/send`,
      headers: sessionB,
      body: { confirmed: true },
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.providerMessageId, approved.body.providerMessageId);
    assert.equal(smtpLog.length - before, 1);

    const second = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: draftBody(boxSend, "held-reject"),
    });
    const rejected = await call(app, {
      method: "POST",
      path: `/api/mail/drafts/${second.body.draftId}/reject`,
      headers: sessionB,
      body: { reason: "wrong_recipient" },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.reason, "wrong_recipient");
    const rejectedList = await call(app, { path: "/api/mail/approvals?bucket=rejected", headers: sessionB });
    const row = rejectedList.body.drafts.find((draft: { id: string }) => draft.id === second.body.draftId);
    assert.equal(row.rejectReason, "wrong_recipient");
    assert.equal(JSON.stringify(row).includes("审批正文"), false);
  } finally {
    delete process.env.NX_INBOX_SEND_DRY_RUN;
    app.close();
  }
});

test("a read-only bound token cannot draft, organize, or send", async () => {
  const app = await boot();
  const created = await call(app, {
    method: "POST",
    path: "/api/account/access-tokens",
    headers: sessionA,
    body: { name: "只读", profile: "readonly", mailboxIds: ["a-one"] },
  });
  assert.equal(created.status, 201);
  const secret = created.body.secret as string;
  for (const method of ["GET", "POST"] as const) {
    const policy = await call(app, {
      method,
      path: "/api/account/send-policy",
      headers: { authorization: `Bearer ${secret}` },
      ...(method === "POST"
        ? {
            body: {
              dryRun: false,
              instanceAllowlist: { enabled: false, addresses: [] },
              connections: [],
            },
          }
        : {}),
    });
    assert.equal(policy.status, 403);
    assert.equal(policy.body.error, "session_required");
  }
  const listed = await call(app, { path: "/api/account/access-tokens", headers: sessionA });
  assert.equal(JSON.stringify(listed.body).includes(secret), false);
  const tools = await call(app, {
    method: "POST",
    path: "/mcp",
    headers: { authorization: `Bearer ${secret}` },
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  const names = tools.body.result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(names.includes("read"));
  assert.equal(names.includes("prepare_draft"), false);
  assert.equal(names.includes("organize"), false);
  assert.equal(names.includes("send"), false);
  const drafted = await call(app, {
    method: "POST",
    path: "/mcp",
    headers: { authorization: `Bearer ${secret}` },
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "prepare_draft", arguments: draftBody(boxA, "token-1") },
    },
  });
  assert.match(drafted.body.error.message, /missing scope: draft/);
  app.close();
});

test("mailboxAccessFor distinguishes unmanaged stub mailboxes from unauthorized connections", () => {
  assert.deepEqual(accounts.mailboxAccessFor("user-b", "gmail-primary"), { kind: "unmanaged" });
  assert.deepEqual(accounts.mailboxAccessFor("user-b", boxA), {
    kind: "connection",
    connectionId: "a-one",
    level: "none",
  });
  assert.deepEqual(accounts.mailboxAccessFor("user-a", boxA), {
    kind: "connection",
    connectionId: "a-one",
    level: "confirm",
  });
});

test("approvals, draft list, and draft detail resolve local addresses without calling remote listMailboxes", async () => {
  const app = await boot();
  const previousListMailboxes = patchable.listMailboxes;
  try {
    await call(app, {
      method: "POST",
      path: "/api/account/grants",
      headers: sessionA,
      body: { userId: "user-b", mailboxId: "a-two", level: "confirm" },
    });
    const created = await call(app, {
      method: "POST",
      path: "/api/mail/drafts",
      headers: sessionA,
      body: draftBody(boxSend, "no-remote-list"),
    });
    assert.equal(created.status, 201);
    const draftId = created.body.draftId as string;

    let remoteListCalls = 0;
    patchable.listMailboxes = async () => {
      remoteListCalls += 1;
      throw new Error("unexpected remote listMailboxes");
    };

    const pendingB = await call(app, { path: "/api/mail/approvals?bucket=pending", headers: sessionB });
    assert.equal(pendingB.status, 200);
    const pendingRow = pendingB.body.drafts.find((item: { id: string }) => item.id === draftId);
    assert.equal(pendingRow?.from, "a@example.test");
    assert.equal(pendingRow?.ownerEmail, "a@example.invalid");

    const pendingA = await call(app, { path: "/api/mail/approvals?bucket=pending", headers: sessionA });
    assert.equal(pendingA.status, 200);

    const mineA = await call(app, { path: "/api/mail/approvals?bucket=mine", headers: sessionA });
    assert.equal(mineA.status, 200);
    const mineRow = mineA.body.drafts.find((item: { id: string }) => item.id === draftId);
    assert.equal(mineRow?.from, "a@example.test");

    const rejectedB = await call(app, { path: "/api/mail/approvals?bucket=rejected", headers: sessionB });
    assert.equal(rejectedB.status, 200);

    const draftsA = await call(app, { path: "/api/mail/drafts", headers: sessionA });
    assert.equal(draftsA.status, 200);
    const draftRow = draftsA.body.drafts.find((item: { id: string }) => item.id === draftId);
    assert.equal(draftRow?.from, "a@example.test");

    const detailB = await call(app, { path: `/api/mail/drafts/${draftId}`, headers: sessionB });
    assert.equal(detailB.status, 200);
    assert.equal(detailB.body.draft.from, "a@example.test");

    assert.equal(remoteListCalls, 0);
  } finally {
    patchable.listMailboxes = previousListMailboxes;
    app.close();
  }
});

test("per-user mcp direct send enables two-step MCP send for personal and named tokens while keeping guards and confirm permissions", async () => {
  const app = await boot();
  const mcpCall = async (token: string, method: string, params?: Record<string, unknown>) =>
    call(app, {
      method: "POST",
      path: "/mcp",
      headers: { authorization: `Bearer ${token}` },
      body: { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) },
    });
  const parseToolResult = (response: { body: { result?: { content?: Array<{ text: string }> } } }) =>
    JSON.parse(response.body.result?.content?.[0]?.text ?? "{}");

  try {
    const cfgA = await call(app, { path: "/api/account/access-config", headers: sessionA });
    const cfgB = await call(app, { path: "/api/account/access-config", headers: sessionB });
    assert.equal(cfgA.body.mcpDirectSend, false);
    assert.equal(cfgB.body.mcpDirectSend, false);
    const tokenA = cfgA.body.accessToken as string;
    const tokenB = cfgB.body.accessToken as string;

    const namedA = await call(app, {
      method: "POST",
      path: "/api/account/access-tokens",
      headers: sessionA,
      body: { name: "MCP直发测试", profile: "draft", mailboxIds: ["a-two"] },
    });
    assert.equal(namedA.status, 201);
    const namedSecretA = namedA.body.secret as string;

    // Default off: neither personal nor named token sees `send`
    const toolsOff = await mcpCall(tokenA, "tools/list");
    assert.equal(toolsOff.body.result.tools.some((t: { name: string }) => t.name === "send"), false);
    const sendOff = await mcpCall(tokenA, "tools/call", {
      name: "send",
      arguments: { draftId: "missing", confirmed: true },
    });
    assert.match(sendOff.body.error.message, /missing scope: send/);

    // Bearer token cannot toggle setting
    const bearerToggle = await call(app, {
      method: "POST",
      path: "/api/account/mcp-direct-send",
      headers: { authorization: `Bearer ${tokenA}` },
      body: { enabled: true },
    });
    assert.equal(bearerToggle.status, 403);
    assert.equal(bearerToggle.body.error, "session_required");

    // Enable dry-run first and enable user-a MCP direct send
    await call(app, {
      method: "POST",
      path: "/api/account/send-policy",
      headers: sessionA,
      body: {
        dryRun: true,
        instanceAllowlist: { enabled: false, addresses: [] },
        connections: [],
      },
    });
    const enabledA = await call(app, {
      method: "POST",
      path: "/api/account/mcp-direct-send",
      headers: sessionA,
      body: { enabled: true },
    });
    assert.equal(enabledA.status, 200);
    assert.equal(enabledA.body.mcpDirectSend, true);

    // User A personal and named tokens see `send`; User B still does not
    const toolsOnA = await mcpCall(tokenA, "tools/list");
    assert.equal(toolsOnA.body.result.tools.some((t: { name: string }) => t.name === "send"), true);
    const toolsOnNamedA = await mcpCall(namedSecretA, "tools/list");
    assert.equal(toolsOnNamedA.body.result.tools.some((t: { name: string }) => t.name === "send"), true);
    const toolsStillOffB = await mcpCall(tokenB, "tools/list");
    assert.equal(toolsStillOffB.body.result.tools.some((t: { name: string }) => t.name === "send"), false);

    // Dry-run guard still respected
    const dryDraft = parseToolResult(
      await mcpCall(tokenA, "tools/call", {
        name: "prepare_draft",
        arguments: draftBody(boxSend, "mcp-direct-dry-1", { to: ["bob@example.test"], text: "MCP 干跑测试正文" }),
      }),
    );
    const smtpBeforeDry = smtpLog.length;
    const drySent = parseToolResult(
      await mcpCall(tokenA, "tools/call", {
        name: "send",
        arguments: { draftId: dryDraft.draftId, confirmed: true },
      }),
    );
    assert.equal(drySent.dryRun, true);
    assert.equal(drySent.sent, false);
    assert.equal(smtpLog.length, smtpBeforeDry);

    // Disable dry-run for real delivery checks
    await call(app, {
      method: "POST",
      path: "/api/account/send-policy",
      headers: sessionA,
      body: {
        dryRun: false,
        instanceAllowlist: { enabled: false, addresses: [] },
        connections: [],
      },
    });

    // Outbound placeholder guard still blocks MCP send
    const placeholderDraft = parseToolResult(
      await mcpCall(tokenA, "tools/call", {
        name: "prepare_draft",
        arguments: draftBody(boxSend, "mcp-direct-placeholder", {
          to: ["bob@example.test"],
          text: "你好 {name}，请查收",
        }),
      }),
    );
    const placeholderBlocked = await mcpCall(tokenA, "tools/call", {
      name: "send",
      arguments: { draftId: placeholderDraft.draftId, confirmed: true },
    });
    assert.match(placeholderBlocked.body.error.message, /leftover_placeholder/);

    // Personal token completes two-step real send
    const smtpBeforePersonal = smtpLog.length;
    const realDraft = parseToolResult(
      await mcpCall(tokenA, "tools/call", {
        name: "prepare_draft",
        arguments: draftBody(boxSend, "mcp-direct-real-1", {
          to: ["bob@example.test"],
          subject: "MCP直发个人令牌",
          text: "这是通过个人访问令牌两步发出的正式邮件",
        }),
      }),
    );
    const realSent = parseToolResult(
      await mcpCall(tokenA, "tools/call", {
        name: "send",
        arguments: { draftId: realDraft.draftId, confirmed: true },
      }),
    );
    assert.equal(realSent.sent, true);
    assert.equal(smtpLog.length, smtpBeforePersonal + 1);

    // Named token sends on bound mailbox, but is rejected for unbound mailbox draft
    const smtpBeforeNamed = smtpLog.length;
    const namedDraft = parseToolResult(
      await mcpCall(namedSecretA, "tools/call", {
        name: "prepare_draft",
        arguments: draftBody(boxSend, "mcp-direct-named-1", {
          to: ["carol@example.test"],
          subject: "MCP直发命名令牌",
          text: "这是通过命名令牌两步发出的正式邮件",
        }),
      }),
    );
    const namedSent = parseToolResult(
      await mcpCall(namedSecretA, "tools/call", {
        name: "send",
        arguments: { draftId: namedDraft.draftId, confirmed: true },
      }),
    );
    assert.equal(namedSent.sent, true);
    assert.equal(smtpLog.length, smtpBeforeNamed + 1);

    const unboundDraft = parseToolResult(
      await mcpCall(tokenA, "tools/call", {
        name: "prepare_draft",
        arguments: draftBody(boxA, "mcp-direct-unbound-1", {
          to: ["carol@example.test"],
          text: "未绑定邮箱草稿",
        }),
      }),
    );
    const unboundRejected = await mcpCall(namedSecretA, "tools/call", {
      name: "send",
      arguments: { draftId: unboundDraft.draftId, confirmed: true },
    });
    assert.match(unboundRejected.body.error.message, /draft not found/);

    // User B with only `draft` grant on a-two cannot send via MCP even after enabling own mcpDirectSend
    await call(app, {
      method: "POST",
      path: "/api/account/grants",
      headers: sessionA,
      body: { userId: "user-b", mailboxId: "a-two", level: "draft" },
    });
    await call(app, {
      method: "POST",
      path: "/api/account/mcp-direct-send",
      headers: sessionB,
      body: { enabled: true },
    });
    const draftByB = parseToolResult(
      await mcpCall(tokenB, "tools/call", {
        name: "prepare_draft",
        arguments: draftBody(boxSend, "mcp-direct-b-no-confirm", {
          to: ["dave@example.test"],
          text: "无确认权限的共享邮箱草稿",
        }),
      }),
    );
    const forbiddenB = await mcpCall(tokenB, "tools/call", {
      name: "send",
      arguments: { draftId: draftByB.draftId, confirmed: true },
    });
    assert.match(forbiddenB.body.error.message, /mailbox_forbidden/);

    // Turning off immediately revokes `send`
    await call(app, {
      method: "POST",
      path: "/api/account/mcp-direct-send",
      headers: sessionA,
      body: { enabled: false },
    });
    const toolsRevokedA = await mcpCall(tokenA, "tools/list");
    assert.equal(toolsRevokedA.body.result.tools.some((t: { name: string }) => t.name === "send"), false);
  } finally {
    await call(app, {
      method: "POST",
      path: "/api/account/mcp-direct-send",
      headers: sessionA,
      body: { enabled: false },
    }).catch(() => undefined);
    await call(app, {
      method: "POST",
      path: "/api/account/mcp-direct-send",
      headers: sessionB,
      body: { enabled: false },
    }).catch(() => undefined);
    app.close();
  }
});
});
