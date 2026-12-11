import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import Database from "better-sqlite3";
import { ImapSmtpProvider, type ImapConfig, type Mailbox } from "./providers.js";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-mcp-config-"));
const CREDENTIALS_KEY_HEX = "1".repeat(64);
const CREDENTIALS_KEY = Buffer.from(CREDENTIALS_KEY_HEX, "hex");

process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
process.env.NX_INBOX_AUDIT_PATH = join(directory, "audit.sqlite");
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_CREDENTIALS_KEY = CREDENTIALS_KEY_HEX;
process.env.NX_INBOX_API_TOKEN = "reader-secret-token";
process.env.NX_INBOX_SEND_TOKEN = "send-secret-token";
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.GOOGLE_CLIENT_SECRET;
delete process.env.GOOGLE_REDIRECT_URI;
delete process.env.MS_CLIENT_ID;
delete process.env.MS_CLIENT_SECRET;
delete process.env.MS_REDIRECT_URI;
delete process.env.MS_TENANT;

const { createApp } = await import("./server.js");
const accounts = await import("./accounts.js");
await accounts.initializeAccounts();

const originalListMailboxes = ImapSmtpProvider.prototype.listMailboxes;
const suffix = Buffer.from("INBOX").toString("base64url");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function encrypt(value: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", CREDENTIALS_KEY, nonce);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decrypt(value: string): string {
  const packed = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", CREDENTIALS_KEY, packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString("utf8");
}

function seedUsersAndTokens(): {
  personalTokenA: string;
  personalTokenB: string;
  namedTokenA: string;
} {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at,role) VALUES (?,?,?,?,?,?)").run(
    "user-a",
    "a@example.test",
    "",
    1,
    now,
    "admin",
  );
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at,role) VALUES (?,?,?,?,?,?)").run(
    "user-b",
    "b@example.test",
    "",
    1,
    now,
    "member",
  );

  const personalTokenA = "nxi_personal_user_a_token";
  const personalTokenB = "nxi_personal_user_b_token";
  db.prepare("INSERT INTO user_api_tokens (token_hash,user_id,secret,created_at) VALUES (?,?,?,?)").run(
    sha256(personalTokenA),
    "user-a",
    encrypt(personalTokenA),
    now,
  );
  db.prepare("INSERT INTO user_api_tokens (token_hash,user_id,secret,created_at) VALUES (?,?,?,?)").run(
    sha256(personalTokenB),
    "user-b",
    encrypt(personalTokenB),
    now,
  );

  db.prepare(
    "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    "box-b-owned",
    "user-b",
    "b@example.test",
    "imap.b.test",
    993,
    "b@example.test",
    encrypt("user-b-secret"),
    now,
  );

  db.prepare(
    "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    "box-a-existing",
    "user-a",
    "existing-a@example.test",
    "imap.existing.test",
    993,
    "existing-a@example.test",
    encrypt("existing-a-secret"),
    now,
  );

  const namedTokenA = "nxi_named_bound_a_token";
  db.prepare(
    "INSERT INTO access_tokens (id,user_id,name,profile,mailbox_ids,token_hash,created_at) VALUES (?,?,?,?,?,?,?)",
  ).run(
    "tok-named-a",
    "user-a",
    "bound-organize",
    "organize",
    JSON.stringify(["box-a-existing"]),
    sha256(namedTokenA),
    now,
  );

  db.close();
  return { personalTokenA, personalTokenB, namedTokenA };
}

const { personalTokenA, personalTokenB, namedTokenA } = seedUsersAndTokens();
const running: Server[] = [];

async function boot(): Promise<Server> {
  const app = await createApp();
  running.push(app);
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  return app;
}

async function mcp(
  app: Server,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: any }> {
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("server not listening");
  const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: response.status, body: await response.json() };
}

function mockImapProbe(handler: (config: ImapConfig) => Promise<Mailbox[]>): void {
  ImapSmtpProvider.prototype.listMailboxes = async function (this: unknown): Promise<Mailbox[]> {
    const config = (this as { suppliedConfig?: ImapConfig }).suppliedConfig;
    if (!config) return [];
    return handler(config);
  };
}

after(() => {
  ImapSmtpProvider.prototype.listMailboxes = originalListMailboxes;
  for (const app of running) app.close();
  rmSync(directory, { recursive: true, force: true });
});

const CONFIG_TOOLS = [
  "list_mailbox_connections",
  "connect_imap_mailbox",
  "update_imap_mailbox",
  "start_oauth_connect",
  "set_mailbox_enabled",
  "delete_mailbox_connection",
] as const;

describe("MCP mailbox connection configuration", { concurrency: 1 }, () => {
  test("tools/list and tools/call strictly gate mailbox config tools to personal access tokens", async () => {
    const app = await boot();
    try {
      const personalList = await mcp(app, personalTokenA, "tools/list");
      assert.equal(personalList.status, 200);
      const personalNames = personalList.body.result.tools.map((t: { name: string }) => t.name);
      for (const toolName of CONFIG_TOOLS) {
        assert.ok(personalNames.includes(toolName), `personal token missing ${toolName}`);
      }
      assert.equal(personalNames.includes("send"), false);

      for (const restrictedToken of [namedTokenA, "reader-secret-token", "send-secret-token"]) {
        const listed = await mcp(app, restrictedToken, "tools/list");
        assert.equal(listed.status, 200);
        const names = listed.body.result.tools.map((t: { name: string }) => t.name);
        for (const toolName of CONFIG_TOOLS) {
          assert.equal(names.includes(toolName), false, `${restrictedToken} should not see ${toolName}`);
        }

        const calls: Array<{ name: string; args: Record<string, unknown> }> = [
          { name: "list_mailbox_connections", args: {} },
          {
            name: "connect_imap_mailbox",
            args: { host: "imap.test.invalid", username: "u@test.invalid", password: "pw" },
          },
          { name: "update_imap_mailbox", args: { connectionId: "box-a-existing", port: 993 } },
          { name: "start_oauth_connect", args: { provider: "google" } },
          { name: "set_mailbox_enabled", args: { connectionId: "box-a-existing", enabled: false } },
          { name: "delete_mailbox_connection", args: { connectionId: "box-a-existing", confirmed: true } },
        ];
        for (const entry of calls) {
          const rejected = await mcp(app, restrictedToken, "tools/call", {
            name: entry.name,
            arguments: entry.args,
          });
          assert.equal(rejected.status, 200);
          assert.match(rejected.body.error?.message ?? "", /^forbidden:/);
        }
      }

      const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
      const existing = db.prepare("SELECT enabled FROM user_mailboxes WHERE id='box-a-existing'").get() as {
        enabled: number;
      };
      db.close();
      assert.equal(existing.enabled, 1);
    } finally {
      app.close();
    }
  });

  test("full IMAP lifecycle: list, connect (with SMTP & auth code), update, toggle, delete with confirmation, and cross-user isolation", async () => {
    const app = await boot();
    const probeCalls: Array<{ host: string; port: number; user: string; pass: string }> = [];
    const authCode = "app-auth-code-secret-123";
    const updatedAuthCode = "updated-auth-code-456";
    const failPassword = "fail-probe-secret-789";

    try {
      const initialList = await mcp(app, personalTokenA, "tools/call", {
        name: "list_mailbox_connections",
        arguments: {},
      });
      assert.equal(initialList.status, 200);
      const initialContent = initialList.body.result.structuredContent;
      assert.equal(initialContent.mailboxes.length, 1);
      assert.equal(initialContent.mailboxes[0].id, "box-a-existing");
      assert.equal(initialContent.oauthProviders.google.configured, false);
      assert.equal(initialContent.oauthProviders.microsoft.configured, false);
      assert.equal(initialContent.oauthProviders.outlookPersonal.configured, false);
      assert.equal(JSON.stringify(initialContent).includes("existing-a-secret"), false);

      mockImapProbe(async (config) => {
        probeCalls.push({ host: config.host, port: config.port, user: config.user, pass: config.pass });
        return [{
          id: `${config.idPrefix ?? "imap"}-${suffix}`,
          displayName: "INBOX",
          address: config.address ?? config.user,
          provider: "imap",
          status: "connected",
        }];
      });

      const connectRes = await mcp(app, personalTokenA, "tools/call", {
        name: "connect_imap_mailbox",
        arguments: {
          host: "imap.work.test",
          port: 993,
          username: "alice@work.test",
          password: authCode,
          smtp_host: "smtp.work.test",
          smtp_username: "alice@work.test",
        },
      });
      assert.equal(connectRes.status, 200);
      const connected = connectRes.body.result.structuredContent;
      assert.equal(connected.ok, true);
      assert.equal(connected.address, "alice@work.test");
      assert.equal(connected.status, "connected");
      assert.equal(connected.smtpConfigured, true);
      assert.match(connected.mailboxId, /^user-imap-/);
      assert.equal(JSON.stringify(connectRes.body).includes(authCode), false);
      assert.deepEqual(probeCalls[0], { host: "imap.work.test", port: 993, user: "alice@work.test", pass: authCode });

      const newId = connected.mailboxId as string;

      const db1 = new Database(process.env.NX_INBOX_AUTH_PATH!);
      const row1 = db1
        .prepare("SELECT secret, status, smtp_host, smtp_port, smtp_username FROM user_mailboxes WHERE id=?")
        .get(newId) as {
          secret: string;
          status: string;
          smtp_host: string;
          smtp_port: number;
          smtp_username: string;
        };
      db1.close();
      assert.equal(row1.secret.includes(authCode), false);
      assert.equal(decrypt(row1.secret), authCode);
      assert.equal(row1.status, "connected");
      assert.equal(row1.smtp_host, "smtp.work.test");
      assert.equal(row1.smtp_port, 465);
      assert.equal(row1.smtp_username, "alice@work.test");

      const mailList = await mcp(app, personalTokenA, "tools/call", { name: "list_mailboxes", arguments: {} });
      assert.ok(
        mailList.body.result.structuredContent.mailboxes.some((m: { id: string }) => m.id === `${newId}-${suffix}`),
      );

      const duplicateRes = await mcp(app, personalTokenA, "tools/call", {
        name: "connect_imap_mailbox",
        arguments: {
          host: "imap.work.test",
          username: "alice@work.test",
          password: authCode,
        },
      });
      assert.match(duplicateRes.body.error?.message ?? "", /^mailbox_exists:/);

      const badPortRes = await mcp(app, personalTokenA, "tools/call", {
        name: "connect_imap_mailbox",
        arguments: {
          host: "imap.work.test",
          port: 70000,
          username: "new@work.test",
          password: authCode,
        },
      });
      assert.match(badPortRes.body.error?.message ?? "", /^invalid_port:/);

      mockImapProbe(async () => {
        throw new Error(`AUTH failed for ${failPassword}`);
      });
      const failedConnect = await mcp(app, personalTokenA, "tools/call", {
        name: "connect_imap_mailbox",
        arguments: {
          host: "imap.broken.test",
          username: "broken@work.test",
          password: failPassword,
        },
      });
      assert.equal(failedConnect.status, 200);
      const failedPayload = failedConnect.body.result.structuredContent;
      assert.equal(failedPayload.ok, true);
      assert.equal(failedPayload.status, "error");
      assert.equal(failedPayload.smtpConfigured, false);
      assert.match(failedPayload.message, /授权码/);
      assert.match(failedPayload.message, /993/);
      assert.equal(JSON.stringify(failedPayload).includes(failPassword), false);

      mockImapProbe(async (config) => {
        probeCalls.push({ host: config.host, port: config.port, user: config.user, pass: config.pass });
        return [];
      });
      const updatedRes = await mcp(app, personalTokenA, "tools/call", {
        name: "update_imap_mailbox",
        arguments: {
          connectionId: newId,
          host: "imap2.work.test",
          port: 1993,
          password: updatedAuthCode,
          smtp_host: "",
        },
      });
      assert.equal(updatedRes.status, 200);
      const updated = updatedRes.body.result.structuredContent;
      assert.equal(updated.ok, true);
      assert.equal(updated.mailboxId, newId);
      assert.equal(updated.status, "connected");
      assert.equal(updated.host, "imap2.work.test");
      assert.equal(updated.port, 1993);
      assert.equal(updated.username, "alice@work.test");
      assert.equal(updated.smtpConfigured, false);
      assert.equal(JSON.stringify(updatedRes.body).includes(updatedAuthCode), false);
      assert.deepEqual(probeCalls[probeCalls.length - 1], {
        host: "imap2.work.test",
        port: 1993,
        user: "alice@work.test",
        pass: updatedAuthCode,
      });

      const db2 = new Database(process.env.NX_INBOX_AUTH_PATH!);
      const row2 = db2
        .prepare("SELECT secret, smtp_host, smtp_port, smtp_username FROM user_mailboxes WHERE id=?")
        .get(newId) as {
          secret: string;
          smtp_host: string | null;
          smtp_port: number | null;
          smtp_username: string | null;
        };
      db2.close();
      assert.notEqual(row2.secret, row1.secret);
      assert.equal(decrypt(row2.secret), updatedAuthCode);
      assert.equal(row2.smtp_host, null);
      assert.equal(row2.smtp_port, null);
      assert.equal(row2.smtp_username, null);

      const setSmtp = await mcp(app, personalTokenA, "tools/call", {
        name: "update_imap_mailbox",
        arguments: {
          connectionId: newId,
          smtp_host: "smtp2.work.test",
          smtp_port: 587,
          smtp_username: "sender@work.test",
        },
      });
      assert.equal(setSmtp.body.result.structuredContent.smtpConfigured, true);
      assert.equal(probeCalls[probeCalls.length - 1].pass, updatedAuthCode);

      const clearSmtpNull = await mcp(app, personalTokenA, "tools/call", {
        name: "update_imap_mailbox",
        arguments: {
          connectionId: newId,
          smtp_host: null,
        },
      });
      assert.equal(clearSmtpNull.body.result.structuredContent.smtpConfigured, false);

      const foreignUpdate = await mcp(app, personalTokenA, "tools/call", {
        name: "update_imap_mailbox",
        arguments: { connectionId: "box-b-owned", host: "evil.test" },
      });
      assert.match(foreignUpdate.body.error?.message ?? "", /^not_found:/);

      const disableRes = await mcp(app, personalTokenA, "tools/call", {
        name: "set_mailbox_enabled",
        arguments: { connectionId: newId, enabled: false },
      });
      assert.deepEqual(disableRes.body.result.structuredContent, {
        ok: true,
        enabled: false,
        status: "disabled",
        connectionId: newId,
      });

      const listWhileDisabled = await mcp(app, personalTokenA, "tools/call", {
        name: "list_mailboxes",
        arguments: {},
      });
      assert.equal(
        listWhileDisabled.body.result.structuredContent.mailboxes.some((m: { id: string }) => m.id === `${newId}-${suffix}`),
        false,
      );

      const enableRes = await mcp(app, personalTokenA, "tools/call", {
        name: "set_mailbox_enabled",
        arguments: { connectionId: newId, enabled: true },
      });
      assert.deepEqual(enableRes.body.result.structuredContent, {
        ok: true,
        enabled: true,
        status: "connected",
        connectionId: newId,
      });

      const foreignToggle = await mcp(app, personalTokenA, "tools/call", {
        name: "set_mailbox_enabled",
        arguments: { connectionId: "box-b-owned", enabled: false },
      });
      assert.match(foreignToggle.body.error?.message ?? "", /^not_found:/);

      for (const badConfirmed of [undefined, false, "true", 1]) {
        const args: Record<string, unknown> = { connectionId: newId };
        if (badConfirmed !== undefined) args.confirmed = badConfirmed;
        const rejectedDelete = await mcp(app, personalTokenA, "tools/call", {
          name: "delete_mailbox_connection",
          arguments: args,
        });
        assert.match(rejectedDelete.body.error?.message ?? "", /^confirmation_required:/);
      }

      const foreignDelete = await mcp(app, personalTokenA, "tools/call", {
        name: "delete_mailbox_connection",
        arguments: { connectionId: "box-b-owned", confirmed: true },
      });
      assert.match(foreignDelete.body.error?.message ?? "", /^not_found:/);

      for (const idToDelete of [newId, failedPayload.mailboxId as string]) {
        const deletedRes = await mcp(app, personalTokenA, "tools/call", {
          name: "delete_mailbox_connection",
          arguments: { connectionId: idToDelete, confirmed: true },
        });
        assert.deepEqual(deletedRes.body.result.structuredContent, {
          ok: true,
          connectionId: idToDelete,
        });
      }

      const dbAfter = new Database(process.env.NX_INBOX_AUTH_PATH!);
      assert.equal(dbAfter.prepare("SELECT id FROM user_mailboxes WHERE id=?").get(newId), undefined);
      assert.ok(dbAfter.prepare("SELECT id FROM user_mailboxes WHERE id='box-b-owned'").get());
      dbAfter.close();

      const auditDb = new Database(process.env.NX_INBOX_AUDIT_PATH!);
      const auditRows = auditDb.prepare("SELECT action, tool, actor, metadata FROM audit").all() as Array<{
        action: string;
        tool: string;
        actor: string;
        metadata: string;
      }>;
      auditDb.close();
      const rawAudit = JSON.stringify(auditRows);
      for (const secret of [authCode, updatedAuthCode, failPassword, "existing-a-secret", "user-b-secret"]) {
        assert.equal(rawAudit.includes(secret), false, `audit leaked ${secret}`);
      }
      assert.ok(auditRows.some((row) => row.action === "mailbox_connected" && row.actor === "user-a"));
      assert.ok(auditRows.some((row) => row.action === "mailbox_updated" && row.actor === "user-a"));
      assert.ok(auditRows.some((row) => row.action === "mailbox_state_changed" && row.actor === "user-a"));
      assert.ok(auditRows.some((row) => row.action === "mailbox_delete_rejected" && row.actor === "user-a"));
      assert.ok(auditRows.some((row) => row.action === "mailbox_deleted" && row.actor === "user-a"));
    } finally {
      ImapSmtpProvider.prototype.listMailboxes = originalListMailboxes;
      app.close();
    }
  });

  test("start_oauth_connect handles unconfigured/configured providers, OAuth list/toggle/delete, and leaks no URLs or secrets to audit", async () => {
    const oauthEnvKeys = [
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "GOOGLE_REDIRECT_URI",
      "MS_CLIENT_ID",
      "MS_CLIENT_SECRET",
      "MS_REDIRECT_URI",
      "MS_TENANT",
    ] as const;
    const savedEnv = new Map(oauthEnvKeys.map((k) => [k, process.env[k]]));
    const app = await boot();
    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);

    try {
      for (const k of oauthEnvKeys) delete process.env[k];

      for (const [provider, expectedMissing] of [
        ["google", ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"]],
        ["microsoft", ["MS_CLIENT_ID", "MS_CLIENT_SECRET", "MS_REDIRECT_URI"]],
        ["outlook", ["MS_CLIENT_ID", "MS_CLIENT_SECRET", "MS_REDIRECT_URI"]],
      ] as const) {
        const res = await mcp(app, personalTokenA, "tools/call", {
          name: "start_oauth_connect",
          arguments: { provider },
        });
        assert.match(res.body.error?.message ?? "", /^oauth_not_configured:/);
        assert.deepEqual(res.body.error?.data?.missing, [...expectedMissing]);
      }

      process.env.GOOGLE_CLIENT_ID = "google-client-id";
      process.env.GOOGLE_CLIENT_SECRET = "google-test-secret";
      process.env.GOOGLE_REDIRECT_URI = "https://inbox.test/api/account/oauth/google/callback";
      process.env.MS_CLIENT_ID = "ms-client-id";
      process.env.MS_CLIENT_SECRET = "ms-test-secret";
      process.env.MS_REDIRECT_URI = "https://inbox.test/api/account/oauth/microsoft/callback";
      process.env.MS_TENANT = "contoso";

      const googleStart = await mcp(app, personalTokenA, "tools/call", {
        name: "start_oauth_connect",
        arguments: { provider: "google" },
      });
      const googlePayload = googleStart.body.result.structuredContent;
      assert.equal(googlePayload.ok, true);
      assert.equal(googlePayload.provider, "google");
      const googleUrl = new URL(googlePayload.authorizeUrl);
      assert.equal(googleUrl.searchParams.get("client_id"), "google-client-id");
      const googleState = googleUrl.searchParams.get("state") ?? "";
      assert.ok(googleState);
      assert.equal(googlePayload.authorizeUrl.includes("google-test-secret"), false);
      assert.equal(accounts.oauthStateStore.take(googleState, "user-b"), null);
      const googleStart2 = await mcp(app, personalTokenA, "tools/call", {
        name: "start_oauth_connect",
        arguments: { provider: "google" },
      });
      const googleState2 = new URL(googleStart2.body.result.structuredContent.authorizeUrl).searchParams.get("state") ?? "";
      assert.deepEqual(accounts.oauthStateStore.take(googleState2, "user-a"), {
        provider: "google",
        tenant: "google",
      });

      const msStart = await mcp(app, personalTokenA, "tools/call", {
        name: "start_oauth_connect",
        arguments: { provider: "microsoft" },
      });
      const msUrl = new URL(msStart.body.result.structuredContent.authorizeUrl);
      assert.match(msUrl.pathname, /\/contoso\/oauth2\/v2\.0\/authorize$/);
      assert.equal(msStart.body.result.structuredContent.authorizeUrl.includes("ms-test-secret"), false);

      const outlookStart = await mcp(app, personalTokenA, "tools/call", {
        name: "start_oauth_connect",
        arguments: { provider: "outlook" },
      });
      const outlookPayload = outlookStart.body.result.structuredContent;
      const outlookUrl = new URL(outlookPayload.authorizeUrl);
      assert.match(outlookUrl.pathname, /\/consumers\/oauth2\/v2\.0\/authorize$/);
      assert.equal(outlookPayload.tenant, "consumers");
      const outlookState = outlookUrl.searchParams.get("state") ?? "";

      const now = new Date().toISOString();
      db.prepare(
        "INSERT INTO user_oauth_connections (id,user_id,provider,address,refresh_token_cipher,scope,status,enabled,created_at,updated_at,tenant) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        "user-gmail-test-1",
        "user-a",
        "google",
        "oauth-a@gmail.test",
        encrypt("super-secret-refresh-token"),
        "openid email",
        "connected",
        1,
        now,
        now,
        "google",
      );

      const listed = await mcp(app, personalTokenA, "tools/call", {
        name: "list_mailbox_connections",
        arguments: {},
      });
      const listedContent = listed.body.result.structuredContent;
      assert.equal(listedContent.oauth.length, 1);
      assert.equal(listedContent.oauth[0].id, "user-gmail-test-1");
      assert.equal(listedContent.oauthProviders.google.configured, true);
      assert.equal(listedContent.oauthProviders.microsoft.configured, true);
      assert.equal(listedContent.oauthProviders.outlookPersonal.configured, true);
      assert.equal(JSON.stringify(listedContent).includes("super-secret-refresh-token"), false);
      assert.equal(JSON.stringify(listedContent).includes("refresh_token_cipher"), false);

      const disabledOauth = await mcp(app, personalTokenA, "tools/call", {
        name: "set_mailbox_enabled",
        arguments: { connectionId: "user-gmail-test-1", enabled: false },
      });
      assert.equal(disabledOauth.body.result.structuredContent.status, "disabled");

      const deletedOauth = await mcp(app, personalTokenA, "tools/call", {
        name: "delete_mailbox_connection",
        arguments: { connectionId: "user-gmail-test-1", confirmed: true },
      });
      assert.deepEqual(deletedOauth.body.result.structuredContent, {
        ok: true,
        connectionId: "user-gmail-test-1",
      });

      const auditDb = new Database(process.env.NX_INBOX_AUDIT_PATH!);
      const oauthAuditRows = auditDb
        .prepare("SELECT action, metadata FROM audit WHERE tool='start_oauth_connect'")
        .all() as Array<{ action: string; metadata: string }>;
      auditDb.close();
      const rawOauthAudit = JSON.stringify(oauthAuditRows);
      for (const sensitive of [
        googlePayload.authorizeUrl,
        msStart.body.result.structuredContent.authorizeUrl,
        outlookPayload.authorizeUrl,
        googleState,
        googleState2,
        outlookState,
        "google-test-secret",
        "ms-test-secret",
        "authorizeUrl",
      ]) {
        assert.equal(rawOauthAudit.includes(sensitive), false, `audit leaked ${sensitive}`);
      }
      assert.ok(oauthAuditRows.some((r) => r.action === "oauth_connect_started"));
      assert.ok(oauthAuditRows.some((r) => r.action === "oauth_connect_failed"));

      const crossUser = await mcp(app, personalTokenB, "tools/call", {
        name: "delete_mailbox_connection",
        arguments: { connectionId: "box-a-existing", confirmed: true },
      });
      assert.match(crossUser.body.error?.message ?? "", /^not_found:/);
    } finally {
      db.close();
      for (const [k, v] of savedEnv) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      app.close();
    }
  });
});
