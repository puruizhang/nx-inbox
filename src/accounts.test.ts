import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { ImapSmtpProvider, ProviderRegistry } from "./providers.js";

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
