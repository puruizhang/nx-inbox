import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertSafeWebhookUrl,
  deliverSignedWebhook,
  emitWebhook,
  isBlockedIpAddress,
  MAX_WEBHOOK_TEXT_CHARS,
  signWebhook,
  WebhookUrlError,
  type DnsLookupFn,
} from "./webhook.js";
import { WebhookStore } from "./webhook-store.js";
import { MailWatcher, type IdleHandle, type WatchableConnection } from "./mail-watcher.js";
import type { Mailbox, Message, MessageSummary, Provider } from "./providers.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const publicLookup: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

test("SSRF guard enforces HTTPS and blocks loopback, private, metadata, and IPv6-mapped addresses", async () => {
  for (const ip of [
    "127.0.0.1",
    "10.0.0.5",
    "172.16.4.1",
    "192.168.1.10",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "2001:db8::1",
    "100::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "64:ff9b::10.0.0.1",
  ]) {
    assert.equal(isBlockedIpAddress(ip), true, `expected ${ip} blocked`);
  }
  assert.equal(isBlockedIpAddress("93.184.216.34"), false);
  assert.equal(isBlockedIpAddress("::ffff:93.184.216.34"), false);
  assert.equal(isBlockedIpAddress("64:ff9b::93.184.216.34"), false);
  assert.equal(isBlockedIpAddress("2606:2800:220:1:248:1893:25c8:1946"), false);

  await assert.rejects(
    () => assertSafeWebhookUrl("http://hooks.example.com/in", { lookup: publicLookup }),
    (err: unknown) => err instanceof WebhookUrlError && err.code === "https_required",
  );
  await assert.rejects(
    () => assertSafeWebhookUrl("https://user:pass@hooks.example.com/in", { lookup: publicLookup }),
    (err: unknown) => err instanceof WebhookUrlError && err.code === "invalid_url",
  );
  await assert.rejects(
    () => assertSafeWebhookUrl("https://localhost/hook", { lookup: publicLookup }),
    (err: unknown) => err instanceof WebhookUrlError && err.code === "private_address_blocked",
  );
  await assert.rejects(
    () => assertSafeWebhookUrl("https://169.254.169.254/latest/meta-data/"),
    (err: unknown) => err instanceof WebhookUrlError && err.code === "private_address_blocked",
  );
  await assert.rejects(
    () =>
      assertSafeWebhookUrl("https://rebind.example/hook", {
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.8", family: 4 },
        ],
      }),
    (err: unknown) => err instanceof WebhookUrlError && err.code === "private_address_blocked",
  );
  const ok = await assertSafeWebhookUrl("https://hooks.example.com/nx-inbox", {
    lookup: publicLookup,
  });
  assert.equal(ok.hostname, "hooks.example.com");
});

test("deliverSignedWebhook signs payload, blocks 30x redirects, retries 5xx, and stops on 400", async () => {
  const secret = "whsec_test_signing_secret_1234";
  const body = JSON.stringify({ event: "webhook.test", at: "2026-12-08T00:00:00.000Z" });
  const sleeps: number[] = [];
  let calls = 0;
  let capturedHeaders: Record<string, string> = {};

  const retryResult = await deliverSignedWebhook(
    { url: "https://hooks.example.com/rx", secret },
    "webhook.test",
    body,
    {
      lookup: publicLookup,
      retryDelaysMs: [0, 5000, 20000],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => new Date("2026-12-08T00:00:10.000Z"),
      fetchImpl: async (_url, init) => {
        calls += 1;
        assert.equal(init?.redirect, "manual");
        capturedHeaders = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
        if (calls === 1) return new Response("err", { status: 500 });
        if (calls === 2) return new Response("busy", { status: 429 });
        return new Response("ok", { status: 200 });
      },
    },
  );
  assert.equal(retryResult.ok, true);
  assert.equal(retryResult.attempts, 3);
  assert.equal(retryResult.httpStatus, 200);
  assert.deepEqual(sleeps, [5000, 20000]);
  const expectedSig = `v1=${signWebhook(secret, capturedHeaders["x-nx-inbox-timestamp"], body)}`;
  assert.equal(capturedHeaders["x-nx-inbox-signature"], expectedSig);
  assert.equal(capturedHeaders["x-nx-inbox-event"], "webhook.test");
  assert.ok(capturedHeaders["x-nx-inbox-delivery"].startsWith("whd_"));

  let redirectCalls = 0;
  const redirectResult = await deliverSignedWebhook(
    { url: "https://hooks.example.com/redir", secret },
    "webhook.test",
    body,
    {
      lookup: publicLookup,
      retryDelaysMs: [0, 5000, 20000],
      sleep: async () => undefined,
      fetchImpl: async () => {
        redirectCalls += 1;
        return new Response("", { status: 302, headers: { location: "http://127.0.0.1:8000/" } });
      },
    },
  );
  assert.equal(redirectResult.ok, false);
  assert.equal(redirectResult.attempts, 1);
  assert.equal(redirectResult.errorCode, "redirect_blocked");
  assert.equal(redirectCalls, 1);

  let badReqCalls = 0;
  const badReqResult = await deliverSignedWebhook(
    { url: "https://hooks.example.com/bad", secret },
    "webhook.test",
    body,
    {
      lookup: publicLookup,
      retryDelaysMs: [0, 5000, 20000],
      sleep: async () => undefined,
      fetchImpl: async () => {
        badReqCalls += 1;
        return new Response("bad", { status: 400 });
      },
    },
  );
  assert.equal(badReqResult.ok, false);
  assert.equal(badReqResult.attempts, 1);
  assert.equal(badReqResult.errorCode, "http_400");
  assert.equal(badReqCalls, 1);
});

test("deliverSignedWebhook validates DNS once per attempt on pinned HTTPS and emitWebhook enforces SSRF + manual redirects", async () => {
  let lookupCalls = 0;
  const pinnedAttempt = await deliverSignedWebhook(
    { url: "https://rebind-check.example/hook", secret: "whsec_pin_test" },
    "webhook.test",
    JSON.stringify({ event: "webhook.test", at: "2026-12-08T00:00:00.000Z" }),
    {
      retryDelaysMs: [0],
      timeoutMs: 200,
      lookup: async () => {
        lookupCalls += 1;
        if (lookupCalls === 1) return [{ address: "198.51.100.1", family: 4 }];
        return [{ address: "127.0.0.1", family: 4 }];
      },
    },
  );
  assert.equal(pinnedAttempt.ok, false);
  assert.equal(lookupCalls, 1);

  const prevUrl = process.env.WEBHOOK_URL;
  const prevSecret = process.env.WEBHOOK_SECRET;
  const prevAllow = process.env.NX_INBOX_ALLOW_PRIVATE_WEBHOOKS;
  try {
    delete process.env.NX_INBOX_ALLOW_PRIVATE_WEBHOOKS;
    process.env.WEBHOOK_SECRET = "legacy-secret";
    let fetchCalls = 0;
    let capturedRedirect: RequestRedirect | undefined;
    const fakeFetch: typeof fetch = async (_url, init) => {
      fetchCalls += 1;
      capturedRedirect = init?.redirect;
      return new Response("ok", { status: 200 });
    };

    process.env.WEBHOOK_URL = "http://127.0.0.1:9999/internal";
    await emitWebhook(
      { event: "send.submitted", at: "2026-12-08T00:00:00.000Z", actor: "u1", draftId: "d1", mailboxId: "m1" },
      fakeFetch,
    );
    assert.equal(fetchCalls, 0);

    process.env.WEBHOOK_URL = "https://169.254.169.254/latest/meta-data/";
    await emitWebhook(
      { event: "send.submitted", at: "2026-12-08T00:00:00.000Z", actor: "u1", draftId: "d1", mailboxId: "m1" },
      fakeFetch,
    );
    assert.equal(fetchCalls, 0);

    process.env.WEBHOOK_URL = "https://hooks.example.com/legacy";
    await emitWebhook(
      { event: "send.submitted", at: "2026-12-08T00:00:00.000Z", actor: "u1", draftId: "d1", mailboxId: "m1" },
      fakeFetch,
      { lookup: publicLookup },
    );
    assert.equal(fetchCalls, 1);
    assert.equal(capturedRedirect, "manual");
  } finally {
    if (prevUrl === undefined) delete process.env.WEBHOOK_URL;
    else process.env.WEBHOOK_URL = prevUrl;
    if (prevSecret === undefined) delete process.env.WEBHOOK_SECRET;
    else process.env.WEBHOOK_SECRET = prevSecret;
    if (prevAllow === undefined) delete process.env.NX_INBOX_ALLOW_PRIVATE_WEBHOOKS;
    else process.env.NX_INBOX_ALLOW_PRIVATE_WEBHOOKS = prevAllow;
  }
});

test("MailWatcher seeds historical mail without flooding, pushes via IMAP IDLE, deduplicates restarts, and honors payload modes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nx-watcher-test-"));
  const dbPath = join(dir, "accounts.sqlite");
  const key = Buffer.alloc(32, 7);
  const store = await WebhookStore.open(dbPath, key);

  try {
    const hookMeta = store.createWebhook({
      userId: "u1",
      name: "Meta Only",
      url: "https://meta.example.com/hook",
      events: ["mail.received"],
      mailboxIds: ["user-imap-1"],
      includeSubject: false,
      includeText: false,
    });
    const hookSubj = store.createWebhook({
      userId: "u1",
      name: "With Subject",
      url: "https://subj.example.com/hook",
      events: ["mail.received"],
      mailboxIds: [],
      includeSubject: true,
      includeText: false,
    });
    const hookText = store.createWebhook({
      userId: "u1",
      name: "With Text",
      url: "https://text.example.com/hook",
      events: ["mail.received"],
      mailboxIds: ["user-imap-1"],
      includeSubject: true,
      includeText: true,
    });

    const inboxId = `user-imap-1-${Buffer.from("INBOX").toString("base64url")}`;
    const longBody = "X".repeat(MAX_WEBHOOK_TEXT_CHARS + 200);
    const messages: MessageSummary[] = [
      {
        id: "user-imap-1-msg-old",
        mailboxId: inboxId,
        subject: "Historical email",
        from: "old@example.test",
        receivedAt: "2026-12-08T01:00:00.000Z",
        labels: ["INBOX"],
      },
    ];
    const fullBodies = new Map<string, Message>([
      [
        "user-imap-1-msg-new",
        {
          id: "user-imap-1-msg-new",
          mailboxId: inboxId,
          subject: "CONFIDENTIAL-SUBJECT-XYZ",
          from: "vip@partner.example",
          to: ["me@example.test"],
          receivedAt: "2026-12-08T02:00:00.000Z",
          labels: ["INBOX"],
          text: `SECRET-BODY-TOKEN-${longBody}`,
          attachments: [{ name: "contract.pdf", contentType: "application/pdf", size: 120 }],
        },
      ],
    ]);

    const fakeProvider: Provider = {
      kind: "imap",
      async listMailboxes(): Promise<Mailbox[]> {
        return [{ id: inboxId, displayName: "INBOX", address: "me@example.test", provider: "imap", status: "connected", connectionId: "user-imap-1", folderRole: "inbox" }];
      },
      async search(): Promise<MessageSummary[]> {
        return [...messages];
      },
      async read(messageId: string): Promise<Message | null> {
        return fullBodies.get(messageId) ?? null;
      },
      async organize(): Promise<void> {},
    };

    const received: Array<{ url: string; payload: Record<string, unknown>; sig: string; ts: string }> = [];
    let idleTrigger: (() => void) | null = null;
    let idleStopped = false;

    const loadTargets = (): WatchableConnection[] => {
      const byUser = store.listUsersWithActiveMailReceived();
      const hooks = byUser.get("u1") ?? [];
      return [
        {
          connectionId: "user-imap-1",
          userId: "u1",
          kind: "imap",
          address: "me@example.test",
          provider: fakeProvider,
          imapConfig: { host: "imap.example.test", port: 993, user: "me", pass: "pw", idPrefix: "user-imap-1" },
          webhooks: hooks,
        },
      ];
    };

    const watcher = new MailWatcher({
      store,
      loadTargets,
      imapFallbackIntervalMs: 600_000,
      idleFactory: (_conn, onExists): IdleHandle => {
        idleTrigger = onExists;
        return {
          stop: () => {
            idleStopped = true;
          },
        };
      },
      deliverOptions: {
        lookup: publicLookup,
        retryDelaysMs: [0],
        fetchImpl: async (url, init) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          received.push({
            url: String(url),
            payload: JSON.parse(String(init?.body ?? "{}")),
            sig: headers["x-nx-inbox-signature"],
            ts: headers["x-nx-inbox-timestamp"],
          });
          return new Response("ok", { status: 200 });
        },
      },
    });

    const seedRes = await watcher.reconcileConnection("user-imap-1");
    assert.equal(seedRes.seeded, true);
    assert.equal(seedRes.delivered, 0);
    assert.equal(received.length, 0);

    watcher.start();
    assert.ok(idleTrigger, "expected IMAP IDLE handle to start");
    await watcher.reconcileConnection("user-imap-1");
    messages.push({
      id: "user-imap-1-msg-new",
      mailboxId: inboxId,
      subject: "CONFIDENTIAL-SUBJECT-XYZ",
      from: "vip@partner.example",
      receivedAt: "2026-12-08T02:00:00.000Z",
      labels: ["INBOX"],
    });
    (idleTrigger as () => void)();
    for (let i = 0; i < 30 && received.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(received.length, 3);

    const metaMsg = received.find((r) => r.url === "https://meta.example.com/hook")!;
    assert.equal(metaMsg.payload.event, "mail.received");
    assert.equal(metaMsg.payload.messageId, "user-imap-1-msg-new");
    assert.equal(metaMsg.payload.hasAttachments, true);
    assert.equal("subject" in metaMsg.payload, false);
    assert.equal("text" in metaMsg.payload, false);

    const subjMsg = received.find((r) => r.url === "https://subj.example.com/hook")!;
    assert.equal(subjMsg.payload.subject, "CONFIDENTIAL-SUBJECT-XYZ");
    assert.equal("text" in subjMsg.payload, false);

    const textMsg = received.find((r) => r.url === "https://text.example.com/hook")!;
    assert.equal(textMsg.payload.subject, "CONFIDENTIAL-SUBJECT-XYZ");
    assert.equal(typeof textMsg.payload.text, "string");
    assert.equal((textMsg.payload.text as string).length, MAX_WEBHOOK_TEXT_CHARS);
    assert.equal(textMsg.payload.textTruncated, true);

    const expectedSig = `v1=${signWebhook(hookText.secret, textMsg.ts, JSON.stringify(textMsg.payload))}`;
    assert.equal(textMsg.sig, expectedSig);

    const again = await watcher.reconcileConnection("user-imap-1");
    assert.equal(again.delivered, 0);
    watcher.stop();
    assert.equal(idleStopped, true);

    const restarted = new MailWatcher({
      store,
      loadTargets,
      enableImapIdle: false,
      deliverOptions: {
        lookup: publicLookup,
        retryDelaysMs: [0],
        fetchImpl: async () => {
          throw new Error("should not deliver duplicate after restart");
        },
      },
    });
    const afterRestart = await restarted.reconcileConnection("user-imap-1");
    assert.equal(afterRestart.delivered, 0);
    assert.equal(received.length, 3);

    const deliveries = store.listDeliveriesForUser("u1");
    assert.equal(deliveries.length, 3);
    const dbBytes = readFileSync(dbPath);
    assert.equal(dbBytes.includes("CONFIDENTIAL-SUBJECT-XYZ"), false);
    assert.equal(dbBytes.includes("SECRET-BODY-TOKEN"), false);
    assert.equal(dbBytes.includes(hookMeta.secret), false);
    assert.equal(dbBytes.includes(hookSubj.secret), false);
    assert.equal(dbBytes.includes(hookText.secret), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MailWatcher hot-reloads IMAP IDLE handles on credential changes and avoids duplicate reconnect timers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nx-watcher-reload-"));
  const dbPath = join(dir, "accounts.sqlite");
  const key = Buffer.alloc(32, 8);
  const store = await WebhookStore.open(dbPath, key);

  try {
    const createdHook = store.createWebhook({
      userId: "u1",
      name: "Reload Hook",
      url: "https://reload.example.com/hook",
      events: ["mail.received"],
      mailboxIds: [],
      includeSubject: false,
      includeText: false,
    });
    const hooks = [{ ...createdHook.webhook, secret: createdHook.secret }];

    let currentPass = "pass-1";
    const startedPasses: string[] = [];
    const stoppedPasses: string[] = [];
    const fakeProvider: Provider = {
      kind: "imap",
      async listMailboxes(): Promise<Mailbox[]> { return []; },
      async search(): Promise<MessageSummary[]> { return []; },
      async read(): Promise<Message | null> { return null; },
      async organize(): Promise<void> {},
    };

    const watcher = new MailWatcher({
      store,
      loadTargets: () => [
        {
          connectionId: "conn-1",
          userId: "u1",
          kind: "imap",
          address: "me@example.test",
          provider: fakeProvider,
          imapConfig: { host: "imap.example.test", port: 993, user: "me", pass: currentPass, idPrefix: "conn-1" },
          webhooks: hooks,
        },
      ],
      imapFallbackIntervalMs: 600_000,
      idleFactory: (conn): IdleHandle => {
        const pass = conn.imapConfig!.pass;
        startedPasses.push(pass);
        return {
          stop: () => {
            stoppedPasses.push(pass);
          },
        };
      },
    });

    watcher.start();
    assert.deepEqual(startedPasses, ["pass-1"]);
    assert.deepEqual(stoppedPasses, []);

    // Unchanged config does not restart IDLE handle
    watcher.syncWatchers();
    assert.deepEqual(startedPasses, ["pass-1"]);
    assert.deepEqual(stoppedPasses, []);

    // Changed credentials stop old handle and open new handle
    currentPass = "pass-2";
    watcher.syncWatchers();
    assert.deepEqual(startedPasses, ["pass-1", "pass-2"]);
    assert.deepEqual(stoppedPasses, ["pass-1"]);
    watcher.stop();
    assert.deepEqual(stoppedPasses, ["pass-1", "pass-2"]);

    // Verify defaultImapIdleFactory schedules at most one reconnect timer when connect throws and emits close
    const { ImapFlow } = await import("imapflow");
    const proto = ImapFlow.prototype as unknown as {
      connect: () => Promise<void>;
      close: () => void;
    };
    const origConnect = proto.connect;
    const origClose = proto.close;
    const origSetTimeout = globalThis.setTimeout;
    let reconnectTimersScheduled = 0;

    proto.connect = async function () {
      throw new Error("boom");
    };
    proto.close = function (this: { emit: (ev: string) => void }) {
      this.emit("close");
    };
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (delay && delay >= 5000) reconnectTimersScheduled += 1;
      return origSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout;

    const defaultWatcher = new MailWatcher({
      store,
      loadTargets: () => [
        {
          connectionId: "conn-default",
          userId: "u1",
          kind: "imap",
          address: "me@example.test",
          provider: fakeProvider,
          imapConfig: { host: "imap.example.test", port: 993, user: "me", pass: "pw", idPrefix: "conn-default" },
          webhooks: hooks,
        },
      ],
      imapFallbackIntervalMs: 600_000,
    });
    try {
      defaultWatcher.start();
      await new Promise((r) => origSetTimeout(r, 20));
      assert.equal(reconnectTimersScheduled, 1);
    } finally {
      defaultWatcher.stop();
      proto.connect = origConnect;
      proto.close = origClose;
      globalThis.setTimeout = origSetTimeout;
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP /api/account/webhooks enforces session-only auth, SSRF, mailbox ownership, user isolation, test ping, and outbound events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nx-webhook-http-"));
  const oldAuth = process.env.NX_INBOX_AUTH_PATH;
  const oldAudit = process.env.NX_INBOX_AUDIT_PATH;
  const oldKey = process.env.NX_INBOX_CREDENTIALS_KEY;
  const oldApi = process.env.NX_INBOX_API_TOKEN;
  const oldSend = process.env.NX_INBOX_SEND_TOKEN;
  const oldOpen = process.env.NX_INBOX_OPEN_REGISTRATION;

  process.env.NX_INBOX_AUTH_PATH = join(dir, "accounts.sqlite");
  process.env.NX_INBOX_AUDIT_PATH = join(dir, "audit.sqlite");
  process.env.NX_INBOX_CREDENTIALS_KEY = "a".repeat(64);
  process.env.NX_INBOX_API_TOKEN = "api-tok";
  process.env.NX_INBOX_SEND_TOKEN = "send-tok";
  process.env.NX_INBOX_OPEN_REGISTRATION = "true";

  const accounts = await import("./accounts.js");
  const { createApp } = await import("./server.js");
  await accounts.initializeAccounts();

  const enc = (v: string) => {
    const n = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", Buffer.from("a".repeat(64), "hex"), n);
    const ct = Buffer.concat([c.update(v, "utf8"), c.final()]);
    return Buffer.concat([n, c.getAuthTag(), ct]).toString("base64");
  };
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");

  const db = new Database(process.env.NX_INBOX_AUTH_PATH!);
  const iso = new Date().toISOString();
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at,role) VALUES (?,?,?,?,?,?)").run("uA", "a@example.test", "x", 1, iso, "admin");
  db.prepare("INSERT INTO users (id,email,password_hash,verified,created_at,role) VALUES (?,?,?,?,?,?)").run("uB", "b@example.test", "x", 1, iso, "member");
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(sha("sessA"), "uA", Date.now() + 60_000);
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(sha("sessB"), "uB", Date.now() + 60_000);
  db.prepare("INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,enabled,status) VALUES (?,?,?,?,?,?,?,?,1,'connected')").run("box-A", "uA", "a@example.test", "imap.a.test", 993, "a", enc("pw"), iso);
  db.prepare("INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,enabled,status) VALUES (?,?,?,?,?,?,?,?,1,'connected')").run("box-B", "uB", "b@example.test", "imap.b.test", 993, "b", enc("pw"), iso);
  db.close();

  const pushed: Array<{ url: string; event: string; body: string; sig: string; ts: string }> = [];
  const app = await createApp({
    webhookDeliverOptions: {
      lookup: publicLookup,
      retryDelaysMs: [0],
      fetchImpl: async (url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        pushed.push({
          url: String(url),
          event: headers["x-nx-inbox-event"],
          body: String(init?.body ?? ""),
          sig: headers["x-nx-inbox-signature"],
          ts: headers["x-nx-inbox-timestamp"],
        });
        return new Response("ok", { status: 200 });
      },
    },
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.address() as { port: number }).port}`;

  try {
    assert.equal((await fetch(`${base}/api/account/webhooks`, { headers: { authorization: "Bearer api-tok" } })).status, 403);
    assert.equal((await fetch(`${base}/api/account/webhooks`)).status, 401);

    const ssrf = await fetch(`${base}/api/account/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "nx_inbox_session=sessA" },
      body: JSON.stringify({ name: "bad", url: "https://127.0.0.1/hook", events: ["mail.received"] }),
    });
    assert.equal(ssrf.status, 400);
    assert.equal((await ssrf.json()).error, "private_address_blocked");

    const foreignBox = await fetch(`${base}/api/account/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "nx_inbox_session=sessA" },
      body: JSON.stringify({ name: "badbox", url: "https://hooks.example.com/a", events: ["mail.received"], mailboxIds: ["box-B"] }),
    });
    assert.equal(foreignBox.status, 400);
    assert.equal((await foreignBox.json()).error, "invalid_mailboxes");

    const createdRes = await fetch(`${base}/api/account/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "nx_inbox_session=sessA" },
      body: JSON.stringify({
        name: "Dify Trigger",
        url: "https://hooks.example.com/dify",
        events: ["mail.received", "draft.rejected"],
        mailboxIds: ["box-A"],
        includeSubject: true,
        includeText: false,
      }),
    });
    assert.equal(createdRes.status, 201);
    const created = (await createdRes.json()) as { webhook: { id: string; enabled: boolean }; secret: string };
    assert.ok(created.webhook.id.startsWith("wh_"));
    assert.ok(created.secret.startsWith("whsec_"));

    const testRes = await fetch(`${base}/api/account/webhooks/${created.webhook.id}/test`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "nx_inbox_session=sessA" },
      body: "{}",
    });
    assert.equal(testRes.status, 200);
    const testJson = (await testRes.json()) as { ok: boolean; delivery: { status: string; httpStatus: number } };
    assert.equal(testJson.ok, true);
    assert.equal(testJson.delivery.httpStatus, 200);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].event, "webhook.test");
    assert.equal(pushed[0].sig, `v1=${signWebhook(created.secret, pushed[0].ts, pushed[0].body)}`);

    const listB = (await (await fetch(`${base}/api/account/webhooks`, { headers: { cookie: "nx_inbox_session=sessB" } })).json()) as { webhooks: unknown[] };
    assert.equal(listB.webhooks.length, 0);
    assert.equal(
      (await fetch(`${base}/api/account/webhooks/${created.webhook.id}`, {
        method: "DELETE",
        headers: { cookie: "nx_inbox_session=sessB" },
      })).status,
      404,
    );

    const rot = (await (await fetch(`${base}/api/account/webhooks/${created.webhook.id}/rotate-secret`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "nx_inbox_session=sessA" },
      body: "{}",
    })).json()) as { ok: boolean; secret: string };
    assert.equal(rot.ok, true);
    assert.notEqual(rot.secret, created.secret);

    const patchRes = await fetch(`${base}/api/account/webhooks/${created.webhook.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: "nx_inbox_session=sessA" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).webhook.enabled, false);

    assert.equal(
      (await fetch(`${base}/api/account/webhooks/${created.webhook.id}`, {
        method: "DELETE",
        headers: { cookie: "nx_inbox_session=sessA" },
      })).status,
      200,
    );
  } finally {
    app.close();
    if (oldAuth === undefined) delete process.env.NX_INBOX_AUTH_PATH;
    else process.env.NX_INBOX_AUTH_PATH = oldAuth;
    if (oldAudit === undefined) delete process.env.NX_INBOX_AUDIT_PATH;
    else process.env.NX_INBOX_AUDIT_PATH = oldAudit;
    if (oldKey === undefined) delete process.env.NX_INBOX_CREDENTIALS_KEY;
    else process.env.NX_INBOX_CREDENTIALS_KEY = oldKey;
    if (oldApi === undefined) delete process.env.NX_INBOX_API_TOKEN;
    else process.env.NX_INBOX_API_TOKEN = oldApi;
    if (oldSend === undefined) delete process.env.NX_INBOX_SEND_TOKEN;
    else process.env.NX_INBOX_SEND_TOKEN = oldSend;
    if (oldOpen === undefined) delete process.env.NX_INBOX_OPEN_REGISTRATION;
    else process.env.NX_INBOX_OPEN_REGISTRATION = oldOpen;
    rmSync(dir, { recursive: true, force: true });
  }
});
