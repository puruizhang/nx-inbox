import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import type { Server } from "node:http";
import Database from "better-sqlite3";
import type { OutgoingMail } from "./providers.js";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-sysmail-"));
process.env.NX_INBOX_AUTH_PATH = join(directory, "accounts.sqlite");
process.env.NX_INBOX_AUDIT_PATH = join(directory, "audit.sqlite");
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_REQUIRE_EMAIL_VERIFICATION = "true";
process.env.NX_INBOX_CREDENTIALS_KEY = "0".repeat(64);
delete process.env.NX_INBOX_SIGNUP_MODE;
delete process.env.SMTP_HOST;
delete process.env.SMTP_PORT;
delete process.env.SMTP_USER;
delete process.env.SMTP_PASS;
delete process.env.SMTP_FROM;

const { createApp } = await import("./server.js");
const accounts = await import("./accounts.js");
const systemMail = await import("./system-mail.js");
await accounts.initializeAccounts();

type CapturedMail = OutgoingMail & { providerMessageId: string };
const delivered: CapturedMail[] = [];
let failNextDelivery = false;

systemMail.setSystemTransportFactory((config) => {
  void config;
  return async (mail) => {
    if (failNextDelivery) {
      failNextDelivery = false;
      throw new Error("system smtp unavailable");
    }
    delivered.push({ ...mail, providerMessageId: "system-mail-1" });
    return { providerMessageId: "system-mail-1" };
  };
});

const app: Server = await createApp();
await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
const address = app.address();
if (!address || typeof address === "string") throw new Error("not listening");
const base = `http://127.0.0.1:${address.port}`;

async function call(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {}, headers: response.headers };
}

function userCount(): number {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const row = db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
  db.close();
  return row.count;
}

function verifiedCount(): number {
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const row = db.prepare("SELECT COUNT(*) AS count FROM users WHERE verified=1").get() as { count: number };
  db.close();
  return row.count;
}

test("signup without a complete system SMTP is refused and stores no user", async () => {
  const before = userCount();
  const response = await call("/api/auth/signup", {
    method: "POST",
    body: { email: "first@example.test", password: "long-enough-pass", terms: true },
  });
  assert.equal(response.status, 503);
  assert.equal(response.body.error, "verification_mail_unavailable");
  assert.equal(userCount(), before);
  assert.equal(delivered.length, 0);
});

test("signup with system SMTP delivers the verification code without leaking it", async () => {
  process.env.SMTP_HOST = "smtp.example.test";
  process.env.SMTP_PORT = "587";
  process.env.SMTP_USER = "mailer@example.test";
  process.env.SMTP_PASS = "test-only-password";
  process.env.SMTP_FROM = "mailer@example.test";

  failNextDelivery = true;
  const failed = await call("/api/auth/signup", {
    method: "POST",
    body: { email: "second@example.test", password: "long-enough-pass", terms: true },
  });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.error, "verification_mail_unavailable");
  assert.equal(userCount(), 0);

  const response = await call("/api/auth/signup", {
    method: "POST",
    body: { email: "second@example.test", password: "long-enough-pass", terms: true },
  });
  assert.equal(response.status, 201);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.requiresVerification, true);
  assert.equal("testCode" in response.body, false);
  const serialized = JSON.stringify(response.body);
  assert.equal(delivered.length, 1);
  const mail = delivered[0];
  assert.equal(mail.to[0], "second@example.test");
  assert.equal(mail.from, "mailer@example.test");
  const code = mail.text.match(/\d{6}/)?.[0];
  assert.ok(code, "verification mail must contain a 6 digit code");
  assert.equal(serialized.includes(code), false);

  assert.equal(userCount(), 1);
  assert.equal(verifiedCount(), 0);

  const verified = await call("/api/auth/verify", {
    method: "POST",
    body: { email: "second@example.test", code },
  });
  assert.equal(verified.status, 200);
  const sessionCookie = verified.headers.get("set-cookie")?.split(";")[0] ?? "";
  assert.ok(sessionCookie.startsWith("nx_inbox_session="));
  assert.equal(verifiedCount(), 1);

  const reused = await call("/api/auth/verify", {
    method: "POST",
    body: { email: "second@example.test", code },
  });
  assert.equal(reused.status, 400);

  const adminHeaders = { cookie: sessionCookie };
  const matrix = await call("/api/account/members", { headers: adminHeaders });
  assert.equal(matrix.body.me.role, "admin");
  const policyBody = { dryRun: true, instanceAllowlist: { enabled: true, addresses: ["allowed@example.test"] }, connections: [] };
  const policy = await call("/api/account/send-policy", { method: "POST", headers: adminHeaders, body: policyBody });
  assert.equal(policy.status, 200);
  assert.deepEqual(policy.body.instanceAllowlist, policyBody.instanceAllowlist);
  assert.deepEqual((await call("/api/account/send-policy", { headers: adminHeaders })).body.instanceAllowlist, policyBody.instanceAllowlist);

  const second = await call("/api/auth/signup", {
    method: "POST", body: { email: "member@example.test", password: "long-enough-pass", terms: true },
  });
  assert.equal(second.status, 201);
  const memberVerified = await call("/api/auth/verify", {
    method: "POST", body: { email: "member@example.test", code: delivered.at(-1)!.text.match(/\d{6}/)![0] },
  });
  assert.equal(memberVerified.status, 200);
  const memberHeaders = { cookie: memberVerified.headers.get("set-cookie")?.split(";")[0] ?? "" };
  const memberStatus = await call("/api/auth/status", { headers: memberHeaders });
  assert.equal(memberStatus.body.user.role, "member");
  assert.equal((await call("/api/account/members", { headers: memberHeaders })).status, 403);
  assert.equal((await call("/api/account/send-policy", { headers: memberHeaders })).status, 403);
  assert.equal((await call("/api/account/send-policy", { method: "POST", headers: memberHeaders, body: policyBody })).status, 403);
  assert.equal((await call("/api/audit", { headers: memberHeaders })).status, 403);
});

test("an expired verification code is refused", async () => {
  const signup = await call("/api/auth/signup", {
    method: "POST",
    body: { email: "third@example.test", password: "long-enough-pass", terms: true },
  });
  assert.equal(signup.status, 201);
  const code = delivered.at(-1)!.text.match(/\d{6}/)![0];
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  db.prepare("UPDATE one_time_tokens SET expires_at=? WHERE purpose='verify'").run(Date.now() - 1000);
  db.close();
  const expired = await call("/api/auth/verify", {
    method: "POST",
    body: { email: "third@example.test", code },
  });
  assert.equal(expired.status, 400);
});

test("reset mail is only delivered to known addresses with identical responses", async () => {
  const before = delivered.length;
  const known = await call("/api/auth/forgot", {
    method: "POST",
    body: { email: "second@example.test" },
  });
  assert.equal(known.status, 200);
  assert.equal(known.body.ok, true);
  assert.equal("testCode" in known.body, false);
  assert.equal(delivered.length, before + 1);
  assert.equal(delivered.at(-1)!.to[0], "second@example.test");
  const unknown = await call("/api/auth/forgot", {
    method: "POST",
    body: { email: "nobody@example.test" },
  });
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.body, known.body);
  assert.equal(delivered.length, before + 1);

  const resetCode = delivered.at(-1)!.text.match(/\d{6}/)![0];
  const reset = await call("/api/auth/reset", {
    method: "POST",
    body: {
      email: "second@example.test",
      code: resetCode,
      password: "another-long-pass",
    },
  });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.ok, true);
});

test("a successful reset invalidates the user's existing sessions", async () => {
  const login = await call("/api/auth/login", {
    method: "POST",
    body: { email: "second@example.test", password: "another-long-pass" },
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  const before = await call("/api/auth/status", { headers: { cookie } });
  assert.equal(before.body.authenticated, true);

  await call("/api/auth/forgot", { method: "POST", body: { email: "second@example.test" } });
  const resetCode = delivered.at(-1)!.text.match(/\d{6}/)![0];
  const reset = await call("/api/auth/reset", {
    method: "POST",
    body: { email: "second@example.test", code: resetCode, password: "third-long-pass" },
  });
  assert.equal(reset.status, 200);
  const after = await call("/api/auth/status", { headers: { cookie } });
  assert.equal(after.body.authenticated, false);
});

test("a delivery failure rolls the unverified user back", async () => {
  const before = userCount();
  failNextDelivery = true;
  const response = await call("/api/auth/signup", {
    method: "POST",
    body: { email: "fourth@example.test", password: "long-enough-pass", terms: true },
  });
  assert.equal(response.status, 503);
  assert.equal(response.body.error, "verification_mail_unavailable");
  assert.equal(userCount(), before);
});

test("failed first signup promotes the earliest concurrent survivor and verification preserves admin", { timeout: 10000 }, async () => {
  process.env.SMTP_HOST = "smtp.example.test";
  process.env.SMTP_PORT = "587";
  process.env.SMTP_USER = "mailer@example.test";
  process.env.SMTP_PASS = "test-only-password";
  process.env.SMTP_FROM = "mailer@example.test";
  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  db.exec("DELETE FROM sessions; DELETE FROM one_time_tokens; DELETE FROM users;");
  let started!: () => void;
  const deliveryStarted = new Promise<void>((resolve) => { started = resolve; });
  let fail!: () => void;
  const deliveryReleased = new Promise<void>((resolve) => { fail = resolve; });
  systemMail.setSystemTransportFactory(() => async (mail) => {
    if (mail.to[0] === "racing-first@example.test") {
      started();
      await deliveryReleased;
      throw new Error("delayed system smtp failure");
    }
    delivered.push({ ...mail, providerMessageId: "race-mail" });
    return { providerMessageId: "race-mail" };
  });
  const signup = (email: string) => call("/api/auth/signup", {
    method: "POST", body: { email, password: "long-enough-pass", terms: true },
  });
  const first = signup("racing-first@example.test");
  try {
    await deliveryStarted;
    assert.equal((await signup("racing-second@example.test")).status, 201);
    assert.equal((await signup("racing-third@example.test")).status, 201);
    const roles = () => db.prepare("SELECT email,role FROM users ORDER BY created_at,rowid").all();
    assert.deepEqual(roles(), [
      { email: "racing-first@example.test", role: "admin" },
      { email: "racing-second@example.test", role: "member" },
      { email: "racing-third@example.test", role: "member" },
    ]);
    fail();
    assert.equal((await first).status, 503);
    assert.deepEqual(roles(), [
      { email: "racing-second@example.test", role: "admin" },
      { email: "racing-third@example.test", role: "member" },
    ]);
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM one_time_tokens WHERE user_id NOT IN (SELECT id FROM users)").get(), { count: 0 });
    for (const [email, role] of [["racing-second@example.test", "admin"], ["racing-third@example.test", "member"]]) {
      const mail = delivered.find((mail) => mail.to[0] === email)!;
      const verified = await call("/api/auth/verify", {
        method: "POST", body: { email, code: mail.text.match(/\d{6}/)![0] },
      });
      assert.equal(verified.status, 200);
      const cookieHeader = { cookie: verified.headers.get("set-cookie")!.split(";")[0] };
      const authStatus = await call("/api/auth/status", { headers: cookieHeader });
      assert.equal(authStatus.body.user.role, role);
      const matrix = await call("/api/account/members", { headers: cookieHeader });
      if (role === "admin") {
        assert.equal(matrix.status, 200);
        assert.equal(matrix.body.me.role, "admin");
      } else {
        assert.equal(matrix.status, 403);
        assert.equal(matrix.body.error, "admin_required");
      }
    }
    assert.equal((await signup("racing-fourth@example.test")).status, 201);
    assert.deepEqual(roles().at(-1), { email: "racing-fourth@example.test", role: "member" });
  } finally {
    fail();
    await first;
    systemMail.setSystemTransportFactory(null);
    db.close();
  }
});

after(() => {
  app.close();
});
