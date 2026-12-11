import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-outlook-"));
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
const graph = await import("./graph-provider.js");
await accounts.initializeAccounts();

function seed(): void {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at) VALUES (?,?,?,?,?)").run("user-a", "a@example.invalid", "", 1, "");
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(
    createHash("sha256").update("session-a").digest("hex"),
    "user-a",
    Date.now() + 60_000,
  );
  db.close();
}
seed();
const sessionA = { cookie: "nx_inbox_session=session-a" };

function fakeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const tokenCalls: string[] = [];
const fake = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  tokenCalls.push(`${req.method} ${url.pathname}`);
  if (url.pathname.endsWith("/token")) {
    fakeJson(res, 200, { access_token: "ms-access", refresh_token: "ms-refresh", expires_in: 3600, scope: graph.GRAPH_OAUTH_SCOPE });
    return;
  }
  if (url.pathname === "/graph/me") {
    fakeJson(res, 200, { mail: "person@outlook.example" });
    return;
  }
  fakeJson(res, 404, {});
});
await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
const port = (fake.address() as { port: number }).port;
graph.setGraphEndpointsOverride({
  authorizeBase: `http://127.0.0.1:${port}/oauth`,
  graphBase: `http://127.0.0.1:${port}/graph`,
});

async function call(app: HttpServer, path: string): Promise<{ status: number; headers: Headers; body: Record<string, any> }> {
  const response = await fetch(`http://127.0.0.1:${(app.address() as { port: number }).port}${path}`, {
    headers: sessionA,
    redirect: "manual",
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) as Record<string, any> : {} };
}

test("personal Outlook uses the consumers tenant and Microsoft 365 stays on organizations", () => {
  assert.match(graph.defaultGraphEndpoints("consumers").authorizeBase, /\/consumers\/oauth2\/v2\.0$/);
  assert.match(graph.defaultGraphEndpoints("organizations").authorizeBase, /\/organizations\/oauth2\/v2\.0$/);
  assert.match(graph.defaultGraphEndpoints("contoso").authorizeBase, /\/contoso\/oauth2\/v2\.0$/);
  assert.equal(graph.defaultGraphEndpoints("consumers").graphBase, "https://graph.microsoft.com/v1.0");
});

test("outlook start is consumers even when MS_TENANT points at an organization", async () => {
  process.env.MS_CLIENT_ID = "ms-client";
  process.env.MS_CLIENT_SECRET = "ms-secret";
  process.env.MS_REDIRECT_URI = "https://inbox.example/api/account/oauth/microsoft/callback";
  process.env.MS_TENANT = "contoso";
  graph.setGraphEndpointsOverride(null);
  const app = await createApp();
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const work = await call(app, "/api/account/oauth/microsoft/start");
  const personal = await call(app, "/api/account/oauth/outlook/start");
  assert.equal(work.status, 200);
  assert.equal(personal.status, 200);
  assert.match(work.body.authorizeUrl, /\/contoso\/oauth2\/v2\.0\/authorize/);
  assert.equal(work.body.authorizeUrl.includes("/consumers/"), false);
  assert.match(personal.body.authorizeUrl, /\/consumers\/oauth2\/v2\.0\/authorize/);
  assert.equal(personal.body.tenant, "consumers");
  assert.equal(personal.body.authorizeUrl.includes("/contoso/"), false);
  assert.equal(personal.body.authorizeUrl.includes("ms-secret"), false);
  app.close();
  delete process.env.MS_TENANT;
  graph.setGraphEndpointsOverride({
    authorizeBase: `http://127.0.0.1:${port}/oauth`,
    graphBase: `http://127.0.0.1:${port}/graph`,
  });
});

test("the personal callback stores tenant consumers separately from an organization connection", async () => {
  const app = await createApp();
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const personal = await call(app, "/api/account/oauth/outlook/start");
  const state = new URL(personal.body.authorizeUrl).searchParams.get("state") ?? "";
  const callback = await fetch(`http://127.0.0.1:${(app.address() as { port: number }).port}/api/account/oauth/microsoft/callback?code=good&state=${encodeURIComponent(state)}`, {
    headers: sessionA,
    redirect: "manual",
  });
  assert.equal(callback.status, 302);
  assert.match(callback.headers.get("location") ?? "", /provider=outlook/);
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const row = db.prepare("SELECT provider, address, tenant FROM user_oauth_connections").get() as { provider: string; address: string; tenant: string };
  db.close();
  assert.equal(row.provider, "microsoft");
  assert.equal(row.address, "person@outlook.example");
  assert.equal(row.tenant, "consumers");
  app.close();
});

after(() => {
  graph.setGraphEndpointsOverride(null);
  fake.close();
  rmSync(directory, { recursive: true, force: true });
});
