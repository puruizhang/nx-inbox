import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import type { Server } from "node:http";
import Database from "better-sqlite3";
import type { OutgoingMail } from "./providers.js";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-sysmail-test-"));
process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
process.env.NX_INBOX_AUDIT_PATH = join(directory, "audit.sqlite");
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_REQUIRE_EMAIL_VERIFICATION = "true";
process.env.NX_INBOX_SIGNUP_MODE = "test";
process.env.NX_INBOX_CREDENTIALS_KEY = "0".repeat(64);

const { createApp } = await import("./server.js");
const accounts = await import("./accounts.js");
const systemMail = await import("./system-mail.js");
await accounts.initializeAccounts();

const delivered: OutgoingMail[] = [];
systemMail.setSystemTransportFactory(() => async (mail) => {
  delivered.push(mail);
  return { providerMessageId: "should-not-happen" };
});

const app: Server = await createApp();
await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
const address = app.address();
if (!address || typeof address === "string") throw new Error("not listening");
const base = `http://127.0.0.1:${address.port}`;

async function call(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: init.body !== undefined ? { "content-type": "application/json" } : {},
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {}, headers: response.headers };
}

test("test mode keeps returning the code in the response and never delivers mail", async () => {
  const signup = await call("/api/auth/signup", {
    method: "POST",
    body: { email: "mode@example.test", password: "long-enough-pass", terms: true },
  });
  assert.equal(signup.status, 201);
  assert.match(String(signup.body.testCode), /^\d{6}$/);
  assert.equal(delivered.length, 0);

  const forgot = await call("/api/auth/forgot", {
    method: "POST",
    body: { email: "mode@example.test" },
  });
  assert.equal(forgot.status, 200);
  assert.match(String(forgot.body.testCode), /^\d{6}$/);
  const forgotUnknown = await call("/api/auth/forgot", {
    method: "POST",
    body: { email: "nobody@example.test" },
  });
  assert.match(String(forgotUnknown.body.testCode), /^\d{6}$/);
  assert.equal(delivered.length, 0);

  const code = String(signup.body.testCode);
  const verified = await call("/api/auth/verify", {
    method: "POST",
    body: { email: "mode@example.test", code },
  });
  assert.equal(verified.status, 200);
  assert.equal(delivered.length, 0);
});

test("reset codes stay 30 minutes valid, single use, and reset drops old sessions", async () => {
  const login = await call("/api/auth/login", {
    method: "POST",
    body: { email: "mode@example.test", password: "long-enough-pass" },
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";

  const forgot = await call("/api/auth/forgot", {
    method: "POST",
    body: { email: "mode@example.test" },
  });
  const code = String(forgot.body.testCode);
  const reset = await call("/api/auth/reset", {
    method: "POST",
    body: { email: "mode@example.test", code, password: "another-long-pass" },
  });
  assert.equal(reset.status, 200);
  const status = await call("/api/auth/status");
  void status;
  const oldSession = await fetch(`${base}/api/auth/status`, {
    headers: { cookie },
  });
  assert.equal(((await oldSession.json()) as { authenticated: boolean }).authenticated, false);

  const reuse = await call("/api/auth/reset", {
    method: "POST",
    body: { email: "mode@example.test", code, password: "yet-another-pass" },
  });
  assert.equal(reuse.status, 400);
});

test("an expired reset code is refused", async () => {
  const forgot = await call("/api/auth/forgot", {
    method: "POST",
    body: { email: "mode@example.test" },
  });
  const code = String(forgot.body.testCode);
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  db.prepare("UPDATE one_time_tokens SET expires_at=? WHERE purpose='reset'").run(Date.now() - 1000);
  db.close();
  const reset = await call("/api/auth/reset", {
    method: "POST",
    body: { email: "mode@example.test", code, password: "third-long-pass" },
  });
  assert.equal(reset.status, 400);
});

after(() => {
  app.close();
  rmSync(directory, { recursive: true, force: true });
});
