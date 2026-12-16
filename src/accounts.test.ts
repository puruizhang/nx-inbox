import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { ImapSmtpProvider, ProviderRegistry } from "./providers.js";
import { resetSecurityState } from "./security.js";
import { setSystemTransportFactory } from "./system-mail.js";

const originalListMailboxes = ImapSmtpProvider.prototype.listMailboxes;

const ENV_KEYS = ["NX_INBOX_AUTH_PATH", "NX_INBOX_OPEN_REGISTRATION", "NX_INBOX_CREDENTIALS_KEY", "NX_INBOX_IMAP_HOST", "NX_INBOX_IMAP_USER", "NX_INBOX_IMAP_PASS"] as const;

async function withFreshAccounts(tag: string, run: (accounts: typeof import("./accounts.js"), directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), `nx-inbox-${tag}-`));
  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
    process.env.NX_INBOX_OPEN_REGISTRATION = "true";
    process.env.NX_INBOX_CREDENTIALS_KEY = "0".repeat(64);
    process.env.NX_INBOX_IMAP_HOST = "imap.example.invalid";
    process.env.NX_INBOX_IMAP_USER = "operator@example.invalid";
    process.env.NX_INBOX_IMAP_PASS = "test-only-password";
    const accounts = await import(`./accounts.js?${tag}=${Date.now()}`);
    await accounts.initializeAccounts();
    await run(accounts, directory);
  } finally {
    ImapSmtpProvider.prototype.listMailboxes = originalListMailboxes;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

function seedUser(db: Database.Database, id: string, email: string): void {
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at) VALUES (?,?,?,?,?)").run(id, email, "", 1, "");
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(
    createHash("sha256").update(`session-${id.slice(-1)}`).digest("hex"),
    id,
    Date.now() + 60000,
  );
}

function seedMailbox(db: Database.Database, id: string, userId: string, address: string, overrides: Record<string, string | number> = {}): void {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 0), nonce);
  const ciphertext = Buffer.concat([cipher.update("test-only-password", "utf8"), cipher.final()]);
  const secret = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
  db.prepare("INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at) VALUES (?,?,?,?,?,?,?,?)").run(
    id,
    userId,
    address,
    "imap.example.invalid",
    993,
    address,
    secret,
    "",
  );
  for (const [column, value] of Object.entries(overrides)) {
    db.prepare(`UPDATE user_mailboxes SET ${column}=? WHERE id=?`).run(value, id);
  }
}

type RouteResponse = { status: number; body: any };

function routeCaller(route: typeof import("./accounts.js").accountRoutes, fallback: ProviderRegistry) {
  return async (init: { method?: string; url: string; headers?: Record<string, string>; body?: unknown }): Promise<RouteResponse> => {
    let text = "";
    const response = {
      setHeader() {},
      writeHead(status: number) {
        this.status = status;
      },
      end(value: string) {
        text = value;
      },
      status: 0,
    };
    const chunks: Array<Buffer> = init.body === undefined ? [] : [Buffer.from(JSON.stringify(init.body), "utf8")];
    const request = {
      method: init.method ?? "GET",
      url: init.url,
      headers: init.headers ?? {},
      [Symbol.asyncIterator]: async function* () {
        for (const chunk of chunks) yield chunk;
      },
    };
    await route(request as never, response as never, fallback);
    return { status: response.status, body: text ? JSON.parse(text) : {} };
  };
}

test("session mailboxes are isolated from environment IMAP and other users", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-accounts-"));
  const previous = {
    path: process.env.NX_INBOX_AUTH_PATH,
    registration: process.env.NX_INBOX_OPEN_REGISTRATION,
    key: process.env.NX_INBOX_CREDENTIALS_KEY,
    host: process.env.NX_INBOX_IMAP_HOST,
    user: process.env.NX_INBOX_IMAP_USER,
    pass: process.env.NX_INBOX_IMAP_PASS,
  };
  const tokenA = "session-a";
  const tokenB = "session-b";
  const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
  try {
    process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
    process.env.NX_INBOX_OPEN_REGISTRATION = "true";
    process.env.NX_INBOX_CREDENTIALS_KEY = "0000000000000000000000000000000000000000000000000000000000000000";
    process.env.NX_INBOX_IMAP_HOST = "imap.example.invalid";
    process.env.NX_INBOX_IMAP_USER = "operator@example.invalid";
    process.env.NX_INBOX_IMAP_PASS = "test-only-password";
    const accounts = await import(`./accounts.js?isolated=${Date.now()}`);
    await accounts.initializeAccounts();
    const database = new Database(process.env.NX_INBOX_AUTH_PATH);
    database.prepare("INSERT INTO users (id,email,password_hash,verified,created_at) VALUES (?,?,?,?,?)").run("user-a", "a@example.invalid", "", 1, "");
    database.prepare("INSERT INTO users (id,email,password_hash,verified,created_at) VALUES (?,?,?,?,?)").run("user-b", "b@example.invalid", "", 1, "");
    database.prepare("INSERT INTO users (id,email,password_hash,verified,created_at) VALUES (?,?,?,?,?)").run("user-empty", "empty@example.invalid", "", 1, "");
    database.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash(tokenA), "user-a", Date.now() + 60000);
    database.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash(tokenB), "user-b", Date.now() + 60000);
    database.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash("session-empty"), "user-empty", Date.now() + 60000);
    const insertMailbox = database.prepare("INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at) VALUES (?,?,?,?,?,?,?,?)");
    insertMailbox.run("a-one", "user-a", "shared@example.invalid", "imap.example.invalid", 993, "shared@example.invalid", "invalid", "");
    insertMailbox.run("a-two", "user-a", "shared@example.invalid", "imap.example.invalid", 993, "shared@example.invalid", "invalid", "");
    insertMailbox.run("b-one", "user-b", "b@example.invalid", "imap.example.invalid", 993, "b@example.invalid", "invalid", "");
    database.close();

    const fallback = new ProviderRegistry([], false);
    const providersB = accounts.accountProviders({ headers: { cookie: `nx_inbox_session=${tokenB}` } } as never, fallback);
    assert.deepEqual(await providersB.listMailboxes(), []);
    await assert.rejects(providersB.search("anything", "a-one"), /unknown mailbox/);
    await assert.rejects(providersB.read("message-a", "a-one"), /unknown mailbox/);
    const responseFor = async (token: string, path: string) => {
      let text = "";
      const response = {
        writeHead(status: number) { this.status = status; },
        end(value: string) { text = value; },
        status: 0,
      };
      await accounts.accountRoutes({ method: "GET", url: path, headers: { cookie: `nx_inbox_session=${token}` } } as never, response as never, fallback);
      return { status: response.status, body: JSON.parse(text) };
    };
    const a = await responseFor(tokenA, "/api/account/mailboxes");
    const b = await responseFor(tokenB, "/api/account/mailboxes");
    const status = await responseFor(tokenB, "/api/auth/status");
    assert.equal(a.body.mailboxes.length, 1);
    assert.equal(a.body.mailboxes[0].address, "shared@example.invalid");
    assert.equal(a.body.mailboxes[0].displayName, "shared@example.invalid");
    assert.equal(b.body.mailboxes.length, 1);
    assert.equal(b.body.mailboxes[0].id, "b-one");
    assert.equal(status.body.user.hasMailboxes, true);
    const emptyUser = await responseFor("session-empty", "/api/auth/status");
    assert.equal(emptyUser.body.user.hasMailboxes, false);
  } finally {
    for (const [key, value] of Object.entries({
      NX_INBOX_AUTH_PATH: previous.path,
      NX_INBOX_OPEN_REGISTRATION: previous.registration,
      NX_INBOX_CREDENTIALS_KEY: previous.key,
      NX_INBOX_IMAP_HOST: previous.host,
      NX_INBOX_IMAP_USER: previous.user,
      NX_INBOX_IMAP_PASS: previous.pass,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("personal access tokens stay scoped to the current user and the current site entry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-access-"));
  const previous = {
    path: process.env.NX_INBOX_AUTH_PATH,
    registration: process.env.NX_INBOX_OPEN_REGISTRATION,
    key: process.env.NX_INBOX_CREDENTIALS_KEY,
    host: process.env.NX_INBOX_IMAP_HOST,
    user: process.env.NX_INBOX_IMAP_USER,
    pass: process.env.NX_INBOX_IMAP_PASS,
    base: process.env.NX_INBOX_PUBLIC_BASE,
  };
  const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
  try {
    process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
    process.env.NX_INBOX_OPEN_REGISTRATION = "true";
    process.env.NX_INBOX_CREDENTIALS_KEY = "0000000000000000000000000000000000000000000000000000000000000000";
    process.env.NX_INBOX_IMAP_HOST = "imap.example.invalid";
    process.env.NX_INBOX_IMAP_USER = "operator@example.invalid";
    process.env.NX_INBOX_IMAP_PASS = "test-only-password";
    process.env.NX_INBOX_PUBLIC_BASE = "/nx-inbox";
    const accounts = await import(`./accounts.js?access=${Date.now()}`);
    await accounts.initializeAccounts();
    const database = new Database(process.env.NX_INBOX_AUTH_PATH);
    database.prepare("INSERT INTO users (id,email,password_hash,verified,created_at) VALUES (?,?,?,?,?)").run("user-a", "a@example.invalid", "", 1, "");
    database.prepare("INSERT INTO users (id,email,password_hash,verified,created_at) VALUES (?,?,?,?,?)").run("user-b", "b@example.invalid", "", 1, "");
    database.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash("session-a"), "user-a", Date.now() + 60000);
    database.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash("session-b"), "user-b", Date.now() + 60000);
    database.prepare("INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at) VALUES (?,?,?,?,?,?,?,?)").run("b-one", "user-b", "b@example.invalid", "imap.example.invalid", 993, "b@example.invalid", "invalid", "");
    database.close();

    const fallback = new ProviderRegistry([], false);
    const call = async (init: { method?: string; url: string; headers?: Record<string, string> }) => {
      let text = "";
      const response = {
        writeHead(status: number) { this.status = status; },
        end(value: string) { text = value; },
        status: 0,
      };
      await accounts.accountRoutes({ method: init.method ?? "GET", url: init.url, headers: init.headers ?? {} } as never, response as never, fallback);
      return { status: response.status, body: JSON.parse(text || "{}") };
    };

    const unauthenticated = await call({ url: "/api/account/access-config" });
    assert.equal(unauthenticated.status, 401);

    const first = await call({
      url: "/api/account/access-config",
      headers: {
        cookie: "nx_inbox_session=session-a",
        host: "inbox.test.invalid",
        "x-forwarded-proto": "http",
      },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.mcpUrl, "http://inbox.test.invalid/nx-inbox/mcp");
    assert.equal(first.body.path, "/mcp");
    assert.deepEqual(first.body.scopes, ["read", "draft", "organize"]);
    assert.match(String(first.body.accessToken), /^nxi_/);
    assert.equal("send" in Object.fromEntries((first.body.scopes as string[]).map((scope: string) => [scope, true])), false);

    const second = await call({
      url: "/api/account/access-config",
      headers: { cookie: "nx_inbox_session=session-a", host: "inbox.test.invalid" },
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.accessToken, first.body.accessToken);
    assert.equal(second.body.mcpUrl, "http://inbox.test.invalid/nx-inbox/mcp");

    const other = await call({
      url: "/api/account/access-config",
      headers: { cookie: "nx_inbox_session=session-b", host: "inbox.test.invalid" },
    });
    assert.notEqual(other.body.accessToken, first.body.accessToken);

    const identityA = accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${first.body.accessToken}` } } as never);
    assert.equal(identityA?.userId, "user-a");
    assert.deepEqual([...(identityA?.scopes ?? [])].sort(), ["draft", "organize", "read"]);
    assert.equal(identityA?.scopes.has("send"), false);
    assert.equal(accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${first.body.accessToken}x` } } as never), null);

    const providersA = accounts.accountProviders({ headers: { authorization: `Bearer ${first.body.accessToken}` } } as never, fallback);
    assert.deepEqual(await providersA.listMailboxes(), []);
    await assert.rejects(providersA.search("anything", "b-one"), /unknown mailbox/);

    const providersB = accounts.accountProviders({ headers: { authorization: `Bearer ${other.body.accessToken}` } } as never, fallback, "user-b");
    assert.equal((await providersB.listMailboxes()).length, 0);

    const leftover = accounts.accountProviders({ headers: { cookie: "nx_inbox_session=expired", authorization: `Bearer ${other.body.accessToken}` } } as never, fallback);
    assert.equal(leftover, fallback);

    const rotated = await call({
      method: "POST",
      url: "/api/account/access-config/rotate",
      headers: { cookie: "nx_inbox_session=session-a", host: "inbox.test.invalid", "x-forwarded-proto": "http" },
    });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.accessToken, first.body.accessToken);
    assert.equal(accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${first.body.accessToken}` } } as never), null);
    assert.equal(accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${rotated.body.accessToken}` } } as never)?.userId, "user-a");
  } finally {
    for (const [key, value] of Object.entries({
      NX_INBOX_AUTH_PATH: previous.path,
      NX_INBOX_OPEN_REGISTRATION: previous.registration,
      NX_INBOX_CREDENTIALS_KEY: previous.key,
      NX_INBOX_IMAP_HOST: previous.host,
      NX_INBOX_IMAP_USER: previous.user,
      NX_INBOX_IMAP_PASS: previous.pass,
      NX_INBOX_PUBLIC_BASE: previous.base,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup adds the enablement and status columns to an old mailbox table and stays idempotent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-migrate-"));
  const previousPath = process.env.NX_INBOX_AUTH_PATH;
  const previousKey = process.env.NX_INBOX_CREDENTIALS_KEY;
  try {
    process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
    delete process.env.NX_INBOX_CREDENTIALS_KEY;
    const legacy = new Database(process.env.NX_INBOX_AUTH_PATH);
    legacy.exec(
      "CREATE TABLE IF NOT EXISTS user_mailboxes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, address TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL, secret TEXT NOT NULL, created_at TEXT NOT NULL)",
    );
    legacy.close();

    const accounts = await import(`./accounts.js?migrate=${Date.now()}`);
    await accounts.initializeAccounts();
    await accounts.initializeAccounts();

    const check = new Database(process.env.NX_INBOX_AUTH_PATH);
    const columns = (check.prepare("PRAGMA table_info(user_mailboxes)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    check.close();
    for (const column of ["enabled", "status", "last_error", "last_checked_at"]) {
      assert.ok(columns.includes(column), `column ${column} missing after migration`);
    }
  } finally {
    if (previousPath === undefined) delete process.env.NX_INBOX_AUTH_PATH;
    else process.env.NX_INBOX_AUTH_PATH = previousPath;
    if (previousKey === undefined) delete process.env.NX_INBOX_CREDENTIALS_KEY;
    else process.env.NX_INBOX_CREDENTIALS_KEY = previousKey;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("duplicate connections are refused and revoking the folded row clears every leftover row", async () => {
  await withFreshAccounts("dup", async (accounts, directory) => {
    const database = new Database(process.env.NX_INBOX_AUTH_PATH!);
    seedUser(database, "user-a", "a@example.invalid");
    seedUser(database, "user-b", "b@example.invalid");
    seedMailbox(database, "a-one", "user-a", "shared@example.invalid", { status: "error", last_error: "IMAP connection or authentication failed" });
    seedMailbox(database, "a-two", "user-a", "shared@example.invalid");
    seedMailbox(database, "b-one", "user-b", "b@example.invalid");
    database.close();

    const fallback = new ProviderRegistry([], false);
    const call = routeCaller(accounts.accountRoutes, fallback);
    const cookie = { cookie: "nx_inbox_session=session-a" };

    const list = await call({ url: "/api/account/mailboxes", headers: cookie });
    assert.equal(list.status, 200);
    assert.equal(list.body.mailboxes.length, 1);
    assert.equal(list.body.mailboxes[0].id, "a-one");
    assert.equal(list.body.mailboxes[0].status, "error");
    assert.equal(list.body.mailboxes[0].lastError, "IMAP connection or authentication failed");

    ImapSmtpProvider.prototype.listMailboxes = async () => [];
    const duplicate = await call({
      method: "POST",
      url: "/api/account/connect",
      headers: cookie,
      body: { host: "imap.example.invalid", port: 993, username: "shared@example.invalid", address: "shared@example.invalid", password: "test-only-password" },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error, "mailbox_exists");
    const count = (address: string, userId: string) => {
      const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
      const row = db.prepare("SELECT COUNT(*) AS count FROM user_mailboxes WHERE address=? AND user_id=?").get(address, userId) as { count: number };
      db.close();
      return row.count;
    };
    assert.equal(count("shared@example.invalid", "user-a"), 2);

    const revoke = await call({ method: "DELETE", url: "/api/account/mailboxes/a-one", headers: cookie });
    assert.equal(revoke.status, 200);
    assert.equal(count("shared@example.invalid", "user-a"), 0);
    assert.equal(count("b@example.invalid", "user-b"), 1);
  });
});

test("disable and enable hide the connection from tools and stay per-user", async () => {
  await withFreshAccounts("toggle", async (accounts) => {
    const database = new Database(process.env.NX_INBOX_AUTH_PATH!);
    seedUser(database, "user-a", "a@example.invalid");
    seedUser(database, "user-b", "b@example.invalid");
    seedMailbox(database, "a-one", "user-a", "a@example.invalid");
    seedMailbox(database, "b-one", "user-b", "b@example.invalid");
    database.close();

    const fallback = new ProviderRegistry([], false);
    const callA = routeCaller(accounts.accountRoutes, fallback);
    const cookieA = { cookie: "nx_inbox_session=session-a" };
    const cookieB = { cookie: "nx_inbox_session=session-b" };
    const mailboxId = `a-one-${Buffer.from("INBOX").toString("base64url")}`;

    ImapSmtpProvider.prototype.listMailboxes = async function (this: unknown) {
      const config = (this as { suppliedConfig?: { idPrefix?: string } }).suppliedConfig;
      if (!config) return [];
      return [{ id: `${config.idPrefix}-${Buffer.from("INBOX").toString("base64url")}`, displayName: "INBOX", address: "", provider: "imap", status: "connected" }];
    };
    const providersA = () => accounts.accountProviders({ headers: cookieA } as never, fallback);
    assert.equal((await providersA().listMailboxes()).length, 1);

    const invalid = await callA({
      method: "POST",
      url: "/api/account/mailboxes/a-one/state",
      headers: cookieA,
      body: { enabled: "yes" },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, "invalid_request");

    const disable = await callA({
      method: "POST",
      url: "/api/account/mailboxes/a-one/state",
      headers: cookieA,
      body: { enabled: false },
    });
    assert.equal(disable.status, 200);
    assert.equal(disable.body.status, "disabled");

    assert.equal((await providersA().listMailboxes()).length, 0);
    await assert.rejects(providersA().search("anything", mailboxId), /unknown mailbox/);

    const listed = await callA({ url: "/api/account/mailboxes", headers: cookieA });
    assert.equal(listed.body.mailboxes.length, 1);
    assert.equal(listed.body.mailboxes[0].status, "disabled");
    assert.equal(listed.body.mailboxes[0].enabled, false);

    const foreign = await callA({
      method: "POST",
      url: "/api/account/mailboxes/a-one/state",
      headers: cookieB,
      body: { enabled: true },
    });
    assert.equal(foreign.status, 404);

    const enable = await callA({
      method: "POST",
      url: "/api/account/mailboxes/a-one/state",
      headers: cookieA,
      body: { enabled: true },
    });
    assert.equal(enable.status, 200);
    assert.equal(enable.body.status, "connected");
    assert.equal((await providersA().listMailboxes()).length, 1);
  });
});

test("optional SMTP ports default to 465 and nonempty invalid ports are rejected", async () => {
  await withFreshAccounts("smtp-port", async (accounts) => {
    const database = new Database(process.env.NX_INBOX_AUTH_PATH!);
    try {
      seedUser(database, "user-a", "a@example.invalid");
      ImapSmtpProvider.prototype.listMailboxes = async () => [];
      const call = routeCaller(accounts.accountRoutes, new ProviderRegistry([], false));
      const connect = (smtp_port: unknown, address: string) => call({
        method: "POST", url: "/api/account/connect", headers: { cookie: "nx_inbox_session=session-a" },
        body: { host: "imap.example.test", username: address, password: "test-password", smtp_host: "smtp.example.test", smtp_port },
      });
      for (const [index, port] of [undefined, null, "", "587", 2525].entries()) {
        const connected = await connect(port, `port-${index}@example.test`);
        assert.equal(connected.status, 201);
        assert.equal(connected.body.status, "connected");
        const saved = database.prepare("SELECT smtp_port FROM user_mailboxes WHERE id=?").get(connected.body.mailboxId);
        assert.deepEqual(saved, { smtp_port: index < 3 ? 465 : Number(port) });
      }
      for (const port of [0, -1, 65536, 465.5, "no-port", "0", "65536", "465.5", " ", true, [], {}]) {
        const rejected = await connect(port, "invalid@example.test");
        assert.equal(rejected.status, 400, JSON.stringify(port));
        assert.equal(rejected.body.error, "SMTP 端口无效");
      }
      assert.deepEqual(database.prepare("SELECT COUNT(*) AS count FROM user_mailboxes").get(), { count: 5 });
    } finally { database.close(); }
  });
});

test("a failed IMAP connect is stored with the unified error text and leaks no secrets", async () => {
  await withFreshAccounts("failconnect", async (accounts) => {
    const database = new Database(process.env.NX_INBOX_AUTH_PATH!);
    seedUser(database, "user-a", "a@example.invalid");
    database.close();

    const fallback = new ProviderRegistry([], false);
    const call = routeCaller(accounts.accountRoutes, fallback);
    const cookie = { cookie: "nx_inbox_session=session-a" };
    ImapSmtpProvider.prototype.listMailboxes = async () => {
      throw new Error("IMAP connection or authentication failed");
    };

    const connected = await call({
      method: "POST",
      url: "/api/account/connect",
      headers: cookie,
      body: { host: "imap.example.invalid", port: 993, username: "a@example.invalid", address: "a@example.invalid", password: "test-only-password" },
    });
    assert.equal(connected.status, 201);
    assert.equal(connected.body.status, "error");
    assert.ok(connected.body.message.includes("连接失败"));
    assert.match(connected.body.message, /授权码/);
    assert.match(connected.body.message, /993/);
    assert.match(connected.body.message, /完整邮箱/);
    assert.doesNotMatch(connected.body.message, /imap\.qq\.com|imap\.163\.com|smtp\.qq\.com/);

    const listed = await call({ url: "/api/account/mailboxes", headers: cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.mailboxes.length, 1);
    assert.equal(listed.body.mailboxes[0].status, "error");
    assert.equal(listed.body.mailboxes[0].lastError, "IMAP connection or authentication failed");
    assert.equal(JSON.stringify(listed.body).includes("test-only-password"), false);

    const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
    const row = db.prepare("SELECT status, last_error FROM user_mailboxes WHERE user_id='user-a'").get() as { status: string; last_error: string };
    db.close();
    assert.equal(row.status, "error");
    assert.equal(row.last_error, "IMAP connection or authentication failed");
    assert.equal(row.last_error.includes("test-only-password"), false);
  });
});

test("named tokens are revealed once, never gain send, and cannot bind someone else's mailbox", async () => {
  await withFreshAccounts("named-tokens", async (accounts) => {
    const database = new Database(process.env.NX_INBOX_AUTH_PATH!);
    seedUser(database, "user-a", "a@example.invalid");
    seedUser(database, "user-b", "b@example.invalid");
    seedMailbox(database, "a-one", "user-a", "a@example.invalid");
    seedMailbox(database, "b-one", "user-b", "b@example.invalid");
    database.close();
    const call = routeCaller(accounts.accountRoutes, new ProviderRegistry([], false, false));
    const cookie = { cookie: "nx_inbox_session=session-a" };
    const created = await call({
      method: "POST",
      url: "/api/account/access-tokens",
      headers: cookie,
      body: { name: "只读助手", profile: "readonly", mailboxIds: ["a-one"] },
    });
    assert.equal(created.status, 201);
    assert.match(String(created.body.secret), /^nxi_/);
    assert.equal(created.body.profile, "readonly");
    const listed = await call({ url: "/api/account/access-tokens", headers: cookie });
    assert.equal(listed.status, 200);
    assert.equal(JSON.stringify(listed.body).includes(String(created.body.secret)), false);
    assert.equal(listed.body.tokens[0].name, "只读助手");
    const identity = accounts.accountBearerIdentity({
      headers: { authorization: `Bearer ${created.body.secret}` },
    } as never);
    assert.deepEqual([...(identity?.scopes ?? [])].sort(), ["read"]);
    assert.equal(identity?.scopes.has("send"), false);
    assert.deepEqual(identity?.boundMailboxIds, ["a-one"]);
    const sendProfile = await call({
      method: "POST",
      url: "/api/account/access-tokens",
      headers: cookie,
      body: { name: "不能发", profile: "send", mailboxIds: ["a-one"] },
    });
    assert.equal(sendProfile.status, 400);
    const foreign = await call({
      method: "POST",
      url: "/api/account/access-tokens",
      headers: cookie,
      body: { name: "别人的", profile: "organize", mailboxIds: ["b-one"] },
    });
    assert.equal(foreign.status, 403);
    const revoked = await call({
      method: "POST",
      url: `/api/account/access-tokens/${created.body.id}/revoke`,
      headers: cookie,
      body: {},
    });
    assert.equal(revoked.status, 200);
    assert.equal(
      accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${created.body.secret}` } } as never),
      null,
    );
  });
});

test("per-user mcp direct send defaults off, requires human session, and toggles all tokens for that user only", async () => {
  await withFreshAccounts("mcp-direct-send", async (accounts) => {
    const database = new Database(process.env.NX_INBOX_AUTH_PATH!);
    seedUser(database, "user-a", "a@example.invalid");
    seedUser(database, "user-b", "b@example.invalid");
    seedMailbox(database, "a-one", "user-a", "a@example.invalid");
    seedMailbox(database, "b-one", "user-b", "b@example.invalid");
    database.close();
    const call = routeCaller(accounts.accountRoutes, new ProviderRegistry([], false, false));
    const cookieA = { cookie: "nx_inbox_session=session-a" };
    const cookieB = { cookie: "nx_inbox_session=session-b" };

    const cfgA0 = await call({ url: "/api/account/access-config", headers: cookieA });
    assert.equal(cfgA0.status, 200);
    assert.equal(cfgA0.body.mcpDirectSend, false);
    assert.deepEqual(cfgA0.body.scopes, ["read", "draft", "organize"]);
    const personalA = String(cfgA0.body.accessToken);

    const cfgB0 = await call({ url: "/api/account/access-config", headers: cookieB });
    assert.equal(cfgB0.status, 200);
    assert.equal(cfgB0.body.mcpDirectSend, false);
    const personalB = String(cfgB0.body.accessToken);

    const namedReadonlyA = await call({
      method: "POST",
      url: "/api/account/access-tokens",
      headers: cookieA,
      body: { name: "A只读", profile: "readonly", mailboxIds: ["a-one"] },
    });
    const namedDraftA = await call({
      method: "POST",
      url: "/api/account/access-tokens",
      headers: cookieA,
      body: { name: "A草稿", profile: "draft", mailboxIds: ["a-one"] },
    });
    const namedDraftB = await call({
      method: "POST",
      url: "/api/account/access-tokens",
      headers: cookieB,
      body: { name: "B草稿", profile: "draft", mailboxIds: ["b-one"] },
    });
    assert.equal(namedReadonlyA.status, 201);
    assert.equal(namedDraftA.status, 201);
    assert.equal(namedDraftB.status, 201);

    const statusA0 = await call({ url: "/api/account/mcp-direct-send", headers: cookieA });
    assert.equal(statusA0.status, 200);
    assert.equal(statusA0.body.mcpDirectSend, false);

    // Bearer tokens must be rejected even if paired with a cookie
    for (const headers of [
      { authorization: `Bearer ${personalA}` },
      { authorization: `Bearer ${personalA}`, ...cookieA },
      { authorization: `Bearer ${namedDraftA.body.secret}` },
    ]) {
      const blocked = await call({
        method: "POST",
        url: "/api/account/mcp-direct-send",
        headers,
        body: { enabled: true },
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.body.error, "session_required");
    }

    const bad = await call({
      method: "POST",
      url: "/api/account/mcp-direct-send",
      headers: cookieA,
      body: { enabled: "true" },
    });
    assert.equal(bad.status, 400);

    const enabledA = await call({
      method: "POST",
      url: "/api/account/mcp-direct-send",
      headers: cookieA,
      body: { enabled: true },
    });
    assert.equal(enabledA.status, 200);
    assert.equal(enabledA.body.mcpDirectSend, true);
    assert.deepEqual(enabledA.body.scopes, ["read", "draft", "organize", "send"]);

    const cfgA1 = await call({ url: "/api/account/access-config", headers: cookieA });
    assert.equal(cfgA1.body.mcpDirectSend, true);
    assert.deepEqual(cfgA1.body.scopes, ["read", "draft", "organize", "send"]);

    assert.equal(
      accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${personalA}` } } as never)?.scopes.has("send"),
      true,
    );
    assert.equal(
      accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${namedReadonlyA.body.secret}` } } as never)?.scopes.has("send"),
      true,
    );
    assert.equal(
      accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${namedDraftA.body.secret}` } } as never)?.scopes.has("send"),
      true,
    );

    // User B stays unaffected
    assert.equal(
      accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${personalB}` } } as never)?.scopes.has("send"),
      false,
    );
    assert.equal(
      accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${namedDraftB.body.secret}` } } as never)?.scopes.has("send"),
      false,
    );

    const disabledA = await call({
      method: "POST",
      url: "/api/account/mcp-direct-send",
      headers: cookieA,
      body: { enabled: false },
    });
    assert.equal(disabledA.status, 200);
    assert.equal(disabledA.body.mcpDirectSend, false);
    assert.equal(
      accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${personalA}` } } as never)?.scopes.has("send"),
      false,
    );
    assert.equal(
      accounts.accountBearerIdentity({ headers: { authorization: `Bearer ${namedDraftA.body.secret}` } } as never)?.scopes.has("send"),
      false,
    );
  });
});

test("verify/resend issues fresh OTP, clears failure tracker, respects rate limits, and reset marks unverified users verified", async () => {
  const prevReq = process.env.NX_INBOX_REQUIRE_EMAIL_VERIFICATION;
  const prevSignupMode = process.env.NX_INBOX_SIGNUP_MODE;
  const prevSmtpHost = process.env.SMTP_HOST;
  const prevSmtpPort = process.env.SMTP_PORT;
  const prevSmtpUser = process.env.SMTP_USER;
  const prevSmtpPass = process.env.SMTP_PASS;
  const prevSmtpFrom = process.env.SMTP_FROM;
  resetSecurityState();
  try {
    process.env.NX_INBOX_REQUIRE_EMAIL_VERIFICATION = "true";
    process.env.NX_INBOX_SIGNUP_MODE = "test";
    await withFreshAccounts("verify-resend", async (accounts) => {
      const call = routeCaller(accounts.accountRoutes, new ProviderRegistry([], false, false));
      const signup = await call({
        method: "POST",
        url: "/api/auth/signup",
        body: { email: "Unverified@Example.test", password: "password123", terms: true },
      });
      assert.equal(signup.status, 201);
      const firstCode = String(signup.body.testCode);
      assert.match(firstCode, /^\d{6}$/);

      // 4 failed attempts (one short of invalidation, leaving failure count at 4)
      for (let i = 0; i < 4; i++) {
        const bad = await call({
          method: "POST",
          url: "/api/auth/verify",
          body: { email: "unverified@example.test", code: "000000" },
        });
        assert.equal(bad.status, 400);
      }

      // Resend clears failure counter and issues a fresh OTP
      const resent = await call({
        method: "POST",
        url: "/api/auth/verify/resend",
        body: { email: "unverified@example.test" },
      });
      assert.equal(resent.status, 200);
      assert.equal(resent.body.ok, true);
      const secondCode = String(resent.body.testCode);
      assert.match(secondCode, /^\d{6}$/);

      // Non-test mode delivers system mail and hides testCode
      delete process.env.NX_INBOX_SIGNUP_MODE;
      process.env.SMTP_HOST = "smtp.example.test";
      process.env.SMTP_PORT = "587";
      process.env.SMTP_USER = "sys@example.test";
      process.env.SMTP_PASS = "sys-pass";
      process.env.SMTP_FROM = "sys@example.test";
      const sentCodes: string[] = [];
      setSystemTransportFactory(() => async (mail) => {
        const match = mail.text.match(/\d{6}/);
        if (match) sentCodes.push(match[0]);
        return { providerMessageId: "sys-1" };
      });
      const mailResent = await call({
        method: "POST",
        url: "/api/auth/verify/resend",
        body: { email: "unverified@example.test" },
      });
      assert.equal(mailResent.status, 200);
      assert.equal("testCode" in mailResent.body, false);
      assert.equal(sentCodes.length, 1);

      // Verify succeeds with the freshly emailed code
      process.env.NX_INBOX_SIGNUP_MODE = "test";
      const verified = await call({
        method: "POST",
        url: "/api/auth/verify",
        body: { email: "unverified@example.test", code: sentCodes[0] },
      });
      assert.equal(verified.status, 200);

      // Unknown or already-verified emails return identical generic 200 with no testCode or mail
      const unknownResend = await call({
        method: "POST",
        url: "/api/auth/verify/resend",
        body: { email: "nobody@example.test" },
      });
      assert.equal(unknownResend.status, 200);
      assert.equal("testCode" in unknownResend.body, false);

      const alreadyVerifiedResend = await call({
        method: "POST",
        url: "/api/auth/verify/resend",
        body: { email: "unverified@example.test" },
      });
      assert.equal(alreadyVerifiedResend.status, 200);
      assert.equal("testCode" in alreadyVerifiedResend.body, false);
      assert.equal(sentCodes.length, 1);

      // Email rate limit (5/15m) triggers 429 on 6th request for same email
      for (let i = 0; i < 5; i++) {
        const res = await call({
          method: "POST",
          url: "/api/auth/verify/resend",
          body: { email: "ratelimited@example.test" },
        });
        assert.equal(res.status, 200);
      }
      const rateLimited = await call({
        method: "POST",
        url: "/api/auth/verify/resend",
        body: { email: "ratelimited@example.test" },
      });
      assert.equal(rateLimited.status, 429);

      // Unverified account resetting password becomes verified and can log in
      resetSecurityState();
      const s2 = await call({
        method: "POST",
        url: "/api/auth/signup",
        body: { email: "resetverify@example.test", password: "password123", terms: true },
      });
      assert.equal(s2.status, 201);
      const forgot = await call({
        method: "POST",
        url: "/api/auth/forgot",
        body: { email: "resetverify@example.test" },
      });
      assert.equal(forgot.status, 200);
      const reset = await call({
        method: "POST",
        url: "/api/auth/reset",
        body: { email: "resetverify@example.test", code: forgot.body.testCode, password: "newpassword123" },
      });
      assert.equal(reset.status, 200);
      const login = await call({
        method: "POST",
        url: "/api/auth/login",
        body: { email: "resetverify@example.test", password: "newpassword123" },
      });
      assert.equal(login.status, 200);
      assert.ok(accounts.findUserIdByEmail("  RESETVERIFY@EXAMPLE.TEST "));
      assert.equal(accounts.findUserIdByEmail("missing@example.test"), null);
    });
  } finally {
    setSystemTransportFactory(null);
    resetSecurityState();
    if (prevReq === undefined) delete process.env.NX_INBOX_REQUIRE_EMAIL_VERIFICATION;
    else process.env.NX_INBOX_REQUIRE_EMAIL_VERIFICATION = prevReq;
    if (prevSignupMode === undefined) delete process.env.NX_INBOX_SIGNUP_MODE;
    else process.env.NX_INBOX_SIGNUP_MODE = prevSignupMode;
    if (prevSmtpHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = prevSmtpHost;
    if (prevSmtpPort === undefined) delete process.env.SMTP_PORT;
    else process.env.SMTP_PORT = prevSmtpPort;
    if (prevSmtpUser === undefined) delete process.env.SMTP_USER;
    else process.env.SMTP_USER = prevSmtpUser;
    if (prevSmtpPass === undefined) delete process.env.SMTP_PASS;
    else process.env.SMTP_PASS = prevSmtpPass;
    if (prevSmtpFrom === undefined) delete process.env.SMTP_FROM;
    else process.env.SMTP_FROM = prevSmtpFrom;
  }
});

test("setMailboxConnectionEnabled preserves error and needs_reauth statuses when enabling", async () => {
  await withFreshAccounts("preserve-status", async (accounts) => {
    const database = new Database(process.env.NX_INBOX_AUTH_PATH!);
    seedUser(database, "user-a", "a@example.invalid");
    seedMailbox(database, "imap-err", "user-a", "err@example.invalid", {
      status: "error",
      last_error: "IMAP connection or authentication failed",
    });
    database.prepare(
      "INSERT INTO user_oauth_connections (id,user_id,provider,address,refresh_token_cipher,scope,status,enabled,last_error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).run("oauth-reauth", "user-a", "google", "oauth@example.invalid", "cipher", "", "needs_reauth", 1, "expired", "", "");
    database.close();

    const imapDirect = accounts.setMailboxConnectionEnabled("user-a", "imap-err", true);
    assert.equal(imapDirect.ok, true);
    if (imapDirect.ok) assert.equal(imapDirect.value.status, "error");

    const imapDisabled = accounts.setMailboxConnectionEnabled("user-a", "imap-err", false);
    assert.equal(imapDisabled.ok, true);
    if (imapDisabled.ok) assert.equal(imapDisabled.value.status, "disabled");

    const imapReenabled = accounts.setMailboxConnectionEnabled("user-a", "imap-err", true);
    assert.equal(imapReenabled.ok, true);
    if (imapReenabled.ok) assert.equal(imapReenabled.value.status, "error");

    const oauthDirect = accounts.setMailboxConnectionEnabled("user-a", "oauth-reauth", true);
    assert.equal(oauthDirect.ok, true);
    if (oauthDirect.ok) assert.equal(oauthDirect.value.status, "needs_reauth");

    const oauthDisabled = accounts.setMailboxConnectionEnabled("user-a", "oauth-reauth", false);
    assert.equal(oauthDisabled.ok, true);
    if (oauthDisabled.ok) assert.equal(oauthDisabled.value.status, "disabled");

    const oauthReenabled = accounts.setMailboxConnectionEnabled("user-a", "oauth-reauth", true);
    assert.equal(oauthReenabled.ok, true);
    if (oauthReenabled.ok) assert.equal(oauthReenabled.value.status, "needs_reauth");
  });
});
