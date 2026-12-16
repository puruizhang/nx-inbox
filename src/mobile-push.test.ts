import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import Database from "better-sqlite3";
import { DraftStore } from "./draft-store.js";
import type { MailWatcher } from "./mail-watcher.js";
import { MobileEventHub } from "./mobile-events.js";
import {
  buildZeroBodyPushPayload,
  isInQuietHours,
  MAX_ZERO_BODY_PUSH_BYTES,
  MobilePushDispatcher,
  MobilePushStore,
} from "./mobile-push.js";
import { ImapSmtpProvider, type Mailbox, type MessageSummary, type OutgoingMail, type SearchOptions, type SmtpTransportFactory } from "./providers.js";
import { resetSecurityState } from "./security.js";
import type { DnsLookupFn } from "./webhook.js";

const directory = mkdtempSync(join(tmpdir(), "nx-inbox-mobile-push-"));
const authPath = join(directory, "accounts.sqlite");
const auditPath = join(directory, "audit.sqlite");
const cachePath = join(directory, "mail-cache.sqlite");
const keyHex = "1".repeat(64);
const keyBuf = Buffer.from(keyHex, "hex");

process.env.NX_INBOX_AUTH_PATH = authPath;
process.env.NX_INBOX_AUDIT_PATH = auditPath;
process.env.NX_INBOX_CACHE_PATH = cachePath;
process.env.NX_INBOX_OPEN_REGISTRATION = "true";
process.env.NX_INBOX_SIGNUP_MODE = "test";
process.env.NX_INBOX_CREDENTIALS_KEY = keyHex;
process.env.NX_INBOX_API_TOKEN = "reader-secret-token";
process.env.NX_INBOX_SEND_TOKEN = "send-secret-token";
process.env.NX_INBOX_PUBLIC_BASE = "/nx-inbox";
delete process.env.NX_INBOX_PUSH_RELAY_URL;
delete process.env.NX_INBOX_SEND_DRY_RUN;

const { createApp } = await import("./server.js");
const accounts = await import("./accounts.js");
await accounts.initializeAccounts();

const publicLookup: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const suffix = Buffer.from("INBOX").toString("base64url");

const fakeInboxByPrefix = new Map<string, MessageSummary[]>();
const originalListMailboxes = ImapSmtpProvider.prototype.listMailboxes;
const originalSearch = ImapSmtpProvider.prototype.search;
const originalRead = ImapSmtpProvider.prototype.read;

ImapSmtpProvider.prototype.listMailboxes = async function (this: unknown): Promise<Mailbox[]> {
  const config = (this as { suppliedConfig?: { idPrefix?: string; address?: string } }).suppliedConfig;
  if (!config) return [];
  const prefix = config.idPrefix ?? "imap";
  return [
    {
      id: `${prefix}-${suffix}`,
      displayName: "INBOX",
      address: config.address ?? "",
      provider: "imap",
      status: "connected",
      connectionId: prefix,
      folderRole: "inbox",
    },
  ];
};

ImapSmtpProvider.prototype.search = async function (
  this: unknown,
  _query: string,
  mailboxId?: string,
  _options?: SearchOptions,
): Promise<MessageSummary[]> {
  const config = (this as { suppliedConfig?: { idPrefix?: string } }).suppliedConfig;
  const prefix = config?.idPrefix ?? "";
  const items = fakeInboxByPrefix.get(prefix) ?? [];
  return mailboxId ? items.filter((m) => m.mailboxId === mailboxId) : items;
};

ImapSmtpProvider.prototype.read = async function (): Promise<never> {
  throw new Error("provider.read must not be called by notify-preview or zero-body watcher");
};

function encryptCred(value: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBuf, nonce);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const runningServers: Server[] = [];

after(() => {
  for (const app of runningServers) app.close();
  ImapSmtpProvider.prototype.listMailboxes = originalListMailboxes;
  ImapSmtpProvider.prototype.search = originalSearch;
  ImapSmtpProvider.prototype.read = originalRead;
  delete process.env.NX_INBOX_PUSH_RELAY_URL;
  rmSync(directory, { recursive: true, force: true });
});

async function call(
  server: Server,
  init: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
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
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? (JSON.parse(text) as Record<string, any>) : {},
  };
}

async function mcpCall(
  server: Server,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const res = await call(server, {
    method: "POST",
    path: "/mcp",
    headers: { authorization: `Bearer ${token}` },
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
  });
  return res;
}

type SseEvent = { event: string; data: Record<string, unknown> };

class SseReader {
  private buffer = "";
  private readonly events: SseEvent[] = [];
  private readonly waiters: Array<() => void> = [];
  private readonly controller = new AbortController();
  private done = false;

  constructor(url: string, headers: Record<string, string>) {
    void this.connect(url, headers);
  }

  private async connect(url: string, headers: Record<string, string>): Promise<void> {
    try {
      const response = await fetch(url, { headers, signal: this.controller.signal });
      if (!response.ok || !response.body) {
        this.done = true;
        this.wake();
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        this.parseFrames();
      }
    } catch {
    } finally {
      this.done = true;
      this.wake();
    }
  }

  private parseFrames(): void {
    while (true) {
      const sep = this.buffer.indexOf("\n\n");
      if (sep < 0) break;
      const frame = this.buffer.slice(0, sep);
      this.buffer = this.buffer.slice(sep + 2);
      if (!frame.trim() || frame.startsWith(":")) continue;
      let eventName = "message";
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length > 0) {
        this.events.push({
          event: eventName,
          data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
        });
        this.wake();
      }
    }
  }

  private wake(): void {
    while (this.waiters.length > 0) {
      this.waiters.shift()!();
    }
  }

  async nextEvent(predicate?: (ev: SseEvent) => boolean, timeoutMs = 3000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const index = predicate
        ? this.events.findIndex(predicate)
        : this.events.length > 0
          ? 0
          : -1;
      if (index >= 0) {
        return this.events.splice(index, 1)[0];
      }
      if (this.done) throw new Error("SSE stream closed before matching event arrived");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Timed out waiting for SSE event");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  hasEvent(predicate: (ev: SseEvent) => boolean): boolean {
    return this.events.some(predicate);
  }

  async waitClosed(timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.done) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Timed out waiting for SSE stream to close");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  close(): void {
    this.controller.abort();
  }
}

describe("PR-2 mobile push, SSE foreground events, notify-preview, and watcher union", { concurrency: 1 }, () => {
  beforeEach(() => {
    resetSecurityState();
    fakeInboxByPrefix.clear();
    delete process.env.NX_INBOX_PUSH_RELAY_URL;
  });

  test("DraftStore non-destructively migrates expiry_notified, tracks created on replay, and atomically claims expiring drafts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nx-draft-expiring-"));
    const dbFile = join(dir, "drafts.sqlite");
    const baseNow = new Date("2026-12-13T10:00:00.000Z");

    try {
      // Seed legacy table without expiry_notified column
      const legacyDb = new Database(dbFile);
      legacyDb.exec(`
        CREATE TABLE drafts (
          id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          mailbox_id TEXT NOT NULL,
          recipients_to TEXT NOT NULL,
          recipients_cc TEXT NOT NULL,
          recipients_bcc TEXT NOT NULL,
          subject_cipher TEXT,
          text_cipher TEXT,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          dry_run INTEGER NOT NULL,
          idempotency_key TEXT,
          content_hash TEXT NOT NULL,
          provider_message_id TEXT,
          source TEXT
        );
      `);
      legacyDb.prepare(
        `INSERT INTO drafts (id, owner, mailbox_id, recipients_to, recipients_cc, recipients_bcc, status, created_at, expires_at, dry_run, content_hash, source)
         VALUES (?, ?, ?, ?, ?, ?, 'prepared', ?, ?, 1, ?, 'mcp')`,
      ).run(
        "draft_legacy_expiring",
        "user-a",
        "box-1",
        '["dest@example.test"]',
        "[]",
        "[]",
        "2026-12-13T09:33:00.000Z",
        "2026-12-13T10:03:00.000Z",
        "hash-legacy",
      );
      legacyDb.close();

      const store1 = await DraftStore.open(dbFile, keyBuf);
      const store2 = await DraftStore.open(dbFile, keyBuf);

      const cols = new Database(dbFile)
        .prepare("PRAGMA table_info(drafts)")
        .all() as Array<{ name: string }>;
      assert.equal(cols.some((c) => c.name === "expiry_notified"), true);

      const firstCreate = store1.createDraft({
        owner: "user-a",
        input: {
          mailboxId: "box-1",
          to: ["dest@example.test"],
          subject: "Fresh Draft",
          text: "Clean text",
        },
        idempotencyKey: "k-1",
        now: baseNow,
        dryRun: true,
        source: "mcp",
      });
      assert.equal(firstCreate.created, true);

      const replay = store1.createDraft({
        owner: "user-a",
        input: {
          mailboxId: "box-1",
          to: ["dest@example.test"],
          subject: "Fresh Draft",
          text: "Clean text",
        },
        idempotencyKey: "k-1",
        now: new Date(baseNow.getTime() + 1000),
        dryRun: true,
        source: "mcp",
      });
      assert.equal(replay.draftId, firstCreate.draftId);
      assert.equal(replay.created, false);

      // Already-expired draft must not be claimed
      store1.createDraft({
        owner: "user-a",
        input: {
          mailboxId: "box-1",
          to: ["dest@example.test"],
          subject: "Already Expired",
          text: "Expired",
        },
        idempotencyKey: "k-expired",
        now: new Date(baseNow.getTime() - 40 * 60 * 1000),
        dryRun: true,
      });

      // Rejected draft within 5 minutes must not be claimed
      const rejected = store1.createDraft({
        owner: "user-a",
        input: {
          mailboxId: "box-1",
          to: ["dest@example.test"],
          subject: "Rejected Soon",
          text: "Rejected",
        },
        idempotencyKey: "k-rejected",
        now: new Date(baseNow.getTime() - 27 * 60 * 1000),
        dryRun: true,
      });
      store1.rejectDraft("user-a", rejected.draftId, baseNow);

      // Claim at baseNow: only draft_legacy_expiring (expires in 3 mins) qualifies; Fresh Draft expires in 30 mins
      const claimed1 = store1.claimExpiringDrafts(baseNow, 5 * 60 * 1000);
      assert.deepEqual(claimed1.map((d) => d.id), ["draft_legacy_expiring"]);

      // Second scan on store2 returns empty because expiry_notified=1 was set atomically
      const claimed2 = store2.claimExpiringDrafts(baseNow, 5 * 60 * 1000);
      assert.deepEqual(claimed2, []);

      // Advance clock to 26 minutes after baseNow: Fresh Draft (expires at +30m) enters 5m window
      const scanLater = new Date(baseNow.getTime() + 26 * 60 * 1000);
      const claimed3 = store2.claimExpiringDrafts(scanLater, 5 * 60 * 1000);
      assert.deepEqual(claimed3.map((d) => d.id), [firstCreate.draftId]);
      assert.deepEqual(store1.claimExpiringDrafts(scanLater, 5 * 60 * 1000), []);

      store1.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("MobilePushStore encrypts targets, buildZeroBodyPushPayload enforces whitelist & 512B limit, and dispatcher handles relay/UnifiedPush/410/quiet hours", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nx-push-unit-"));
    const dbFile = join(dir, "accounts.sqlite");
    const store = await MobilePushStore.open(dbFile, keyBuf);

    try {
      const secretDeviceToken = "apns-super-secret-device-token-001";
      const secretUpEndpoint = "https://push.example.com/unifiedpush/secret-topic-xyz";

      const sub1 = store.upsert({
        userId: "u1",
        sessionTokenHash: "hash-sess-1",
        transport: "apns_relay",
        endpointOrToken: secretDeviceToken,
        events: ["draft.prepared", "approval.requested", "mail.received"],
        quietHours: { enabled: true, startHour: 22, endHour: 7, allowApprovals: true },
        now: new Date("2026-12-13T10:00:00.000Z"),
      });
      assert.ok(sub1.id.startsWith("push_"));

      // Idempotent overwrite keeps id, updates events, clears last_error
      store.recordError(sub1.id, "http_502");
      const sub1Overwrite = store.upsert({
        userId: "u1",
        sessionTokenHash: "hash-sess-1",
        transport: "apns_relay",
        endpointOrToken: secretDeviceToken,
        events: ["draft.prepared", "approval.requested", "draft.expiring", "mail.received"],
        quietHours: { enabled: true, startHour: 22, endHour: 7, allowApprovals: true },
        now: new Date("2026-12-13T10:01:00.000Z"),
      });
      assert.equal(sub1Overwrite.id, sub1.id);
      assert.equal(sub1Overwrite.lastError, null);

      const sub2 = store.upsert({
        userId: "u2",
        sessionTokenHash: "hash-sess-2",
        transport: "unifiedpush",
        endpointOrToken: secretUpEndpoint,
        events: ["mail.received", "approval.requested"],
        quietHours: { enabled: true, startHour: 9, endHour: 17, allowApprovals: false },
      });
      assert.deepEqual(store.listUsersWithEvent("mail.received").sort(), ["u1", "u2"]);
      assert.deepEqual(store.listUsersWithEvent("draft.expiring"), ["u1"]);

      // Secrets must never appear in plaintext inside SQLite
      const dbBytes = readFileSync(dbFile);
      assert.equal(dbBytes.includes(secretDeviceToken), false);
      assert.equal(dbBytes.includes(secretUpEndpoint), false);

      // Strict zero-body payload builder checks
      const maliciousInput = {
        instanceId: "inst-1",
        event: "draft.prepared",
        resourceId: "draft_".padEnd(700, "x"),
        expiresAt: "2026-12-13T10:30:00.000Z",
        badge: 3,
        subject: "CONFIDENTIAL-SUBJECT",
        text: "CONFIDENTIAL-BODY",
        from: "alice@example.test",
        to: ["bob@example.test"],
        ownerEmail: "owner@example.test",
        attachments: [{ name: "a.pdf" }],
        token: "nxs_secret",
      } as unknown as Parameters<typeof buildZeroBodyPushPayload>[0];
      const built = buildZeroBodyPushPayload(maliciousInput);
      assert.ok(Buffer.byteLength(built, "utf8") <= MAX_ZERO_BODY_PUSH_BYTES);
      const parsedBuilt = JSON.parse(built) as Record<string, unknown>;
      assert.deepEqual(
        Object.keys(parsedBuilt).sort(),
        ["badge", "event", "expiresAt", "instanceId", "resourceId", "v"],
      );
      assert.equal(parsedBuilt.v, 1);

      // Quiet hours evaluation
      assert.equal(isInQuietHours({ enabled: true, startHour: 22, endHour: 7, allowApprovals: true }, new Date("2026-12-13T23:30:00Z")), true);
      assert.equal(isInQuietHours({ enabled: true, startHour: 22, endHour: 7, allowApprovals: true }, new Date("2026-12-13T05:00:00Z")), true);
      assert.equal(isInQuietHours({ enabled: true, startHour: 22, endHour: 7, allowApprovals: true }, new Date("2026-12-13T12:00:00Z")), false);

      // Relay delivery skips cleanly when NX_INBOX_PUSH_RELAY_URL is unset
      const outbound: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
      let clock = new Date("2026-12-13T23:30:00.000Z"); // Inside u1 overnight quiet hours (22..7)
      const dispatcher = new MobilePushDispatcher({
        store,
        now: () => clock,
        deliverOptions: {
          lookup: publicLookup,
          fetchImpl: async (url, init) => {
            outbound.push({
              url: String(url),
              headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
              body: String(init?.body ?? ""),
            });
            return new Response("ok", { status: 200 });
          },
        },
      });

      const skippedRelay = await dispatcher.dispatchToUser("u1", "approval.requested", { resourceId: "draft_1" });
      assert.equal(skippedRelay[0]?.skipped, true);
      assert.equal(outbound.length, 0);

      // SSRF guard blocks private relay URL unless allowPrivate=true
      process.env.NX_INBOX_PUSH_RELAY_URL = "http://127.0.0.1:9999/relay";
      const blockedRelay = await dispatcher.dispatchToUser("u1", "approval.requested", { resourceId: "draft_1" });
      assert.equal(blockedRelay[0]?.ok, false);
      assert.equal(blockedRelay[0]?.errorCode, "https_required");

      // Valid HTTPS relay URL works; quiet hours suppress draft.prepared but allow approval.requested
      process.env.NX_INBOX_PUSH_RELAY_URL = "https://relay.example.com/push";
      await dispatcher.dispatchToUser("u1", "draft.prepared", { resourceId: "draft_quiet" });
      assert.equal(outbound.length, 0);

      await dispatcher.dispatchToUser("u1", "approval.requested", {
        resourceId: "draft_urgent",
        expiresAt: "2026-12-14T00:00:00.000Z",
      });
      assert.equal(outbound.length, 1);
      assert.equal(outbound[0].url, "https://relay.example.com/push");
      assert.equal(outbound[0].headers["x-nx-push-transport"], "apns_relay");
      assert.equal(outbound[0].headers["x-nx-push-token"], secretDeviceToken);
      assert.equal(outbound[0].body.includes(secretDeviceToken), false);
      const relayJson = JSON.parse(outbound[0].body) as Record<string, unknown>;
      assert.equal(relayJson.event, "approval.requested");
      assert.equal(relayJson.resourceId, "draft_urgent");

      // u2 has quietHours 9..17 with allowApprovals=false; at 10:00 UTC approval.requested is suppressed
      clock = new Date("2026-12-13T10:00:00.000Z");
      await dispatcher.dispatchToUser("u2", "approval.requested", { resourceId: "draft_suppressed" });
      assert.equal(outbound.length, 1);

      // sendTestPush bypasses quiet hours and delivers
      const testRes = await dispatcher.sendTestPush(sub2);
      assert.equal(testRes.ok, true);
      assert.equal(outbound.length, 2);
      assert.equal(outbound[1].url, secretUpEndpoint);

      // HTTP 410 Gone auto-deletes subscription
      const goneDispatcher = new MobilePushDispatcher({
        store,
        now: () => clock,
        deliverOptions: {
          lookup: publicLookup,
          fetchImpl: async () => new Response("gone", { status: 410 }),
        },
      });
      const goneResult = await goneDispatcher.deliverToSubscription(sub2, "mail.received", { resourceId: "msg-1" });
      assert.equal(goneResult.deleted, true);
      assert.equal(goneResult.httpStatus, 410);
      assert.equal(store.getById(sub2.id), null);
      assert.equal(store.listByUser("u2").length, 0);

      // Local allowPrivate relay test server works when allowPrivate: true
      const localHits: string[] = [];
      const localRelay = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          localHits.push(Buffer.concat(chunks).toString("utf8"));
          res.writeHead(202).end();
        });
      });
      await new Promise<void>((resolve) => localRelay.listen(0, "127.0.0.1", resolve));
      const localPort = (localRelay.address() as { port: number }).port;
      try {
        process.env.NX_INBOX_PUSH_RELAY_URL = `http://127.0.0.1:${localPort}/relay`;
        const localDispatcher = new MobilePushDispatcher({
          store,
          now: () => new Date("2026-12-13T12:00:00.000Z"),
          deliverOptions: { allowPrivate: true },
        });
        const okLocal = await localDispatcher.dispatchToUser("u1", "draft.prepared", { resourceId: "draft_local" });
        assert.equal(okLocal[0]?.ok, true);
        assert.equal(localHits.length, 1);
      } finally {
        localRelay.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("MobileEventHub enforces max 3 streams per user by evicting oldest and publishes strictly zero-body frames", async () => {
    const hub = new MobileEventHub({ maxStreamsPerUser: 3, heartbeatIntervalMs: 60_000 });
    const ended: number[] = [];
    const written: string[][] = [[], [], [], []];

    const makePair = (idx: number) => {
      const req = {
        setTimeout: () => {},
        socket: { setTimeout: () => {} },
        once: () => req,
        off: () => req,
      } as unknown as IncomingMessage;
      const res = {
        writableEnded: false,
        setTimeout: () => {},
        writeHead: () => res,
        write: (chunk: string) => {
          written[idx].push(chunk);
          return true;
        },
        end: () => {
          (res as { writableEnded: boolean }).writableEnded = true;
          ended.push(idx);
        },
        once: () => res,
        off: () => res,
      } as unknown as ServerResponse;
      return { req, res };
    };

    for (let i = 0; i < 4; i++) {
      const { req, res } = makePair(i);
      hub.attach("user-sse", req, res);
    }

    assert.equal(hub.streamCount("user-sse"), 3);
    assert.deepEqual(ended, [0]);

    const sent = hub.publish("user-sse", "draft.prepared", {
      resourceId: "draft_99",
      mailboxId: "box_99",
      expiresAt: "2026-12-13T12:30:00.000Z",
    });
    assert.equal(sent, 3);
    assert.equal(written[0].some((c) => c.includes("draft_99")), false);
    assert.equal(written[3].some((c) => c.includes("event: draft.prepared")), true);
    hub.closeAll();
    assert.equal(hub.streamCount("user-sse"), 0);
  });

  test("MobileEventHub enforces maxTotalStreams (503), evicts backpressured clients, and replays missed events via Last-Event-ID", async () => {
    const hub = new MobileEventHub({
      maxStreamsPerUser: 2,
      maxTotalStreams: 3,
      maxBufferedBytes: 2048,
      replayBufferSize: 2,
      heartbeatIntervalMs: 60_000,
    });

    const makeMock = (options: {
      lastEventId?: string;
      writeResult?: boolean;
      writableLength?: number;
    } = {}) => {
      let statusCode = 0;
      const chunks: string[] = [];
      let ended = false;
      const req = {
        headers: options.lastEventId ? { "last-event-id": options.lastEventId } : {},
        setTimeout: () => {},
        socket: { setTimeout: () => {} },
        once: () => req,
        off: () => req,
      } as unknown as IncomingMessage;
      const res = {
        writableEnded: false,
        destroyed: false,
        writableLength: options.writableLength ?? 0,
        setTimeout: () => {},
        writeHead: (code: number) => {
          statusCode = code;
          return res;
        },
        write: (chunk: string) => {
          chunks.push(chunk);
          return options.writeResult ?? true;
        },
        end: (chunk?: string) => {
          if (chunk) chunks.push(chunk);
          (res as { writableEnded: boolean }).writableEnded = true;
          ended = true;
        },
        once: () => res,
        off: () => res,
      } as unknown as ServerResponse;
      return {
        req,
        res,
        chunks,
        getStatus: () => statusCode,
        isEnded: () => ended,
      };
    };

    const s1 = makeMock();
    const s2 = makeMock();
    const s3 = makeMock();
    const overflow = makeMock();
    hub.attach("u1", s1.req, s1.res);
    hub.attach("u2", s2.req, s2.res);
    hub.attach("u3", s3.req, s3.res);
    hub.attach("u4", overflow.req, overflow.res);

    assert.equal(hub.streamCount(), 3);
    assert.equal(overflow.getStatus(), 503);
    assert.equal(overflow.isEnded(), true);

    const slow = makeMock({ writeResult: false, writableLength: 4096 });
    hub.closeAll();
    hub.attach("u-slow", slow.req, slow.res);
    const slowDelivered = hub.publish("u-slow", "draft.prepared", { resourceId: "d-slow" });
    assert.equal(slowDelivered, 0);
    assert.equal(slow.isEnded(), true);
    assert.equal(hub.streamCount("u-slow"), 0);

    const live = makeMock();
    hub.attach("u-replay", live.req, live.res);
    hub.publish("u-replay", "draft.prepared", { resourceId: "d1" });
    const firstFrame = live.chunks.find((c) => c.includes("d1")) ?? "";
    const idMatch = firstFrame.match(/^id: ([^\n]+)/m);
    assert.ok(idMatch, `expected id header in ${firstFrame}`);
    const cursorAfterD1 = idMatch[1];

    hub.publish("u-replay", "draft.prepared", { resourceId: "d2" });
    hub.publish("u-replay", "draft.prepared", { resourceId: "d3" });

    const reconnected = makeMock({ lastEventId: cursorAfterD1 });
    hub.attach("u-replay", reconnected.req, reconnected.res);
    assert.equal(reconnected.chunks.some((c) => c.includes("d2")), true);
    assert.equal(reconnected.chunks.some((c) => c.includes("d3")), true);
    assert.equal(reconnected.chunks.some((c) => c.includes("d1")), false);

    const stale = makeMock({ lastEventId: "old-epoch:1" });
    hub.attach("u-replay", stale.req, stale.res);
    assert.equal(stale.chunks.some((c) => c.includes("event: resync")), true);
    hub.closeAll();

    const tinyHub = new MobileEventHub({ maxTrackedUsers: 1, replayBufferSize: 4, heartbeatIntervalMs: 60_000 });
    const c1 = makeMock();
    tinyHub.attach("evict-u1", c1.req, c1.res);
    tinyHub.publish("evict-u1", "draft.prepared", { resourceId: "e1" });
    const oldCursor = (c1.chunks.find((c) => c.includes("e1")) ?? "").match(/^id: ([^\n]+)/m)?.[1] ?? "";
    assert.ok(oldCursor);
    tinyHub.closeAll();
    tinyHub.publish("evict-u2", "draft.prepared", { resourceId: "e2" });
    tinyHub.publish("evict-u1", "draft.prepared", { resourceId: "e3" });
    const c2 = makeMock({ lastEventId: oldCursor });
    tinyHub.attach("evict-u1", c2.req, c2.res);
    assert.equal(c2.chunks.some((c) => c.includes("event: resync")), true);
    tinyHub.closeAll();
  });

  test("MobilePushDispatcher bounds concurrent fan-out across users and devices", async () => {
    const poolDir = mkdtempSync(join(tmpdir(), "nx-push-pool-"));
    const poolDb = join(poolDir, "push.sqlite");
    const poolStore = await MobilePushStore.open(poolDb, Buffer.alloc(32, 3));
    try {
      for (let u = 0; u < 5; u++) {
        for (let d = 0; d < 4; d++) {
          poolStore.upsert({
            userId: `user-${u}`,
            sessionTokenHash: `sess-${u}-${d}`,
            transport: "unifiedpush",
            endpointOrToken: `https://push.example.com/u${u}-d${d}`,
            events: ["draft.prepared"],
            quietHours: null,
          });
        }
      }
      let inFlight = 0;
      let peakInFlight = 0;
      let totalCalls = 0;
      const dispatcher = new MobilePushDispatcher({
        store: poolStore,
        instanceId: "inst-pool",
        maxConcurrent: 4,
        deliverOptions: {
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          fetchImpl: async () => {
            inFlight += 1;
            totalCalls += 1;
            if (inFlight > peakInFlight) peakInFlight = inFlight;
            await new Promise((resolve) => setTimeout(resolve, 15));
            inFlight -= 1;
            return new Response("ok", { status: 201 });
          },
        },
      });
      const [firstBatch, secondBatch] = await Promise.all([
        dispatcher.dispatchToUsers(
          ["user-0", "user-1", "user-2"],
          "draft.prepared",
          { resourceId: "draft_pool_1" },
        ),
        dispatcher.dispatchToUsers(
          ["user-3", "user-4"],
          "draft.prepared",
          { resourceId: "draft_pool_2" },
        ),
      ]);
      assert.equal(firstBatch.length + secondBatch.length, 20);
      assert.equal(totalCalls, 20);
      assert.ok(peakInFlight <= 4, `expected peak concurrency <= 4, got ${peakInFlight}`);
      assert.ok(peakInFlight >= 2, `expected parallel fan-out, got peak ${peakInFlight}`);
    } finally {
      poolStore.close();
      rmSync(poolDir, { recursive: true, force: true });
    }
  });

  test("end-to-end: zero-body push & SSE, idempotency, owner+confirm recipients, sanitized notify-preview (0 audit pollution), SSRF, session cascade, and MailWatcher union", async () => {
    // Prepare clean users & connections in accounts.sqlite
    const db = new Database(authPath);
    db.exec(`
      DELETE FROM access_tokens;
      DELETE FROM mailbox_grants;
      DELETE FROM user_mailboxes;
      DELETE FROM user_oauth_connections;
      DELETE FROM sessions;
      DELETE FROM users;
    `);
    const nowIso = "2026-12-13T10:00:00.000Z";
    const insertUser = db.prepare(
      "INSERT INTO users (id, email, password_hash, verified, created_at, role) VALUES (?, ?, ?, 1, ?, ?)",
    );
    // Use real scrypt-compatible or signup flow below; seed users & API tokens directly for Alice/Bob/Charlie/Dave
    for (const [id, email, role] of [
      ["alice", "alice@example.test", "admin"],
      ["bob", "bob@example.test", "member"],
      ["charlie", "charlie@example.test", "approver"],
      ["dave", "dave@example.test", "member"],
      ["watcher-only", "watcher@example.test", "member"],
    ] as const) {
      insertUser.run(id, email, "", nowIso, role);
    }

    // Sessions (mobile nxs_ tokens)
    const insertSession = db.prepare(
      "INSERT INTO sessions (token_hash, user_id, expires_at, client_type, session_id, platform, created_at) VALUES (?, ?, ?, 'mobile', ?, 'ios', ?)",
    );
    const aliceMob = "nxs_alice_mobile_secret_token_1";
    const charlieMob = "nxs_charlie_mobile_secret_token_1";
    const daveMob = "nxs_dave_mobile_secret_token_1";
    const bobMob = "nxs_bob_mobile_secret_token_1";
    const watcherMob = "nxs_watcher_mobile_secret_token_1";
    const expiresFuture = Date.now() + 86_400_000;

    insertSession.run(sha256Hex(aliceMob), "alice", expiresFuture, "sess_alice_1", nowIso);
    insertSession.run(sha256Hex(charlieMob), "charlie", expiresFuture, "sess_charlie_1", nowIso);
    insertSession.run(sha256Hex(daveMob), "dave", expiresFuture, "sess_dave_1", nowIso);
    insertSession.run(sha256Hex(bobMob), "bob", expiresFuture, "sess_bob_1", nowIso);
    insertSession.run(sha256Hex(watcherMob), "watcher-only", expiresFuture, "sess_watcher_1", nowIso);

    // Mailboxes:
    // Alice owns IMAP connection "alice-imap" (ZERO rows for Alice in mailbox_grants!)
    // Alice also owns OAuth connection "alice-oauth" (ZERO rows for Alice in mailbox_grants!)
    // watcher-only owns IMAP connection "watch-imap" (0 webhooks!)
    db.prepare(
      "INSERT INTO user_mailboxes (id, user_id, address, host, port, username, secret, created_at, enabled, status, smtp_host, smtp_port, smtp_username) VALUES (?, ?, ?, ?, 993, ?, ?, ?, 1, 'connected', ?, 465, ?)",
    ).run("alice-imap", "alice", "alice@example.test", "imap.alice.test", "alice", encryptCred("pw"), nowIso, "smtp.alice.test", "alice");
    db.prepare(
      "INSERT INTO user_oauth_connections (id, user_id, provider, address, refresh_token_cipher, scope, status, enabled, created_at, updated_at) VALUES (?, 'alice', 'google', 'alice-oauth@gmail.example', ?, '', 'connected', 1, ?, ?)",
    ).run("alice-oauth", encryptCred("oauth-refresh"), nowIso, nowIso);
    db.prepare(
      "INSERT INTO user_mailboxes (id, user_id, address, host, port, username, secret, created_at, enabled, status) VALUES (?, ?, ?, ?, 993, ?, ?, ?, 1, 'connected')",
    ).run("watch-imap", "watcher-only", "watcher@example.test", "imap.watch.test", "watcher", encryptCred("pw"), nowIso);

    // Grants on alice-imap: bob=draft, charlie=confirm, dave=read. (ZERO rows for alice!)
    // Grants on alice-oauth: bob=draft, charlie=confirm, dave=read.
    for (const box of ["alice-imap", "alice-oauth"]) {
      db.prepare("INSERT INTO mailbox_grants (user_id, mailbox_id, level) VALUES (?, ?, ?)").run("bob", box, "draft");
      db.prepare("INSERT INTO mailbox_grants (user_id, mailbox_id, level) VALUES (?, ?, ?)").run("charlie", box, "confirm");
      db.prepare("INSERT INTO mailbox_grants (user_id, mailbox_id, level) VALUES (?, ?, ?)").run("dave", box, "read");
    }

    // Named API tokens for Bob & Alice to call MCP prepare_draft
    const bobApiToken = "nxi_bob_draft_api_token_secret";
    const aliceApiToken = "nxi_alice_draft_api_token_secret";
    db.prepare(
      "INSERT INTO access_tokens (id, user_id, name, profile, mailbox_ids, token_hash, created_at) VALUES (?, ?, ?, 'draft', ?, ?, ?)",
    ).run("tok_bob", "bob", "bob-draft", JSON.stringify(["alice-imap", "alice-oauth"]), sha256Hex(bobApiToken), nowIso);
    db.prepare(
      "INSERT INTO access_tokens (id, user_id, name, profile, mailbox_ids, token_hash, created_at) VALUES (?, ?, ?, 'draft', ?, ?, ?)",
    ).run("tok_alice", "alice", "alice-draft", JSON.stringify(["alice-imap"]), sha256Hex(aliceApiToken), nowIso);
    db.close();

    // Seed fakeInbox for watcher-only BEFORE starting MailWatcher
    const watchInboxId = `watch-imap-${suffix}`;
    fakeInboxByPrefix.set("watch-imap", [
      {
        id: "watch-imap-msg-old",
        mailboxId: watchInboxId,
        subject: "Old mail before watcher",
        from: "old@example.test",
        receivedAt: "2026-12-13T09:00:00.000Z",
        labels: ["INBOX"],
      },
    ]);

    process.env.NX_INBOX_PUSH_RELAY_URL = "https://relay.example.com/push";

    let clock = new Date("2026-12-13T10:00:00.000Z");
    const outboundBodies: Array<{ url: string; headers: Record<string, string>; rawBody: string; json: Record<string, unknown> }> = [];
    let nextPushStatus = 200;
    const hooks: {
      watcher: MailWatcher | null;
      scanExpiring: (() => Promise<number>) | null;
    } = { watcher: null, scanExpiring: null };

    const app = await createApp({
      now: () => clock,
      enableMailWatcher: true,
      mailWatcherOptions: {
        enableImapIdle: false,
        imapFallbackIntervalMs: 600_000,
        oauthPollIntervalMs: 600_000,
        onReady: (w) => {
          hooks.watcher = w;
        },
      },
      onExpiringScanReady: (fn) => {
        hooks.scanExpiring = fn;
      },
      mobilePushDeliverOptions: {
        lookup: publicLookup,
        fetchImpl: async (url, init) => {
          const rawBody = String(init?.body ?? "");
          outboundBodies.push({
            url: String(url),
            headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
            rawBody,
            json: JSON.parse(rawBody) as Record<string, unknown>,
          });
          return new Response("ok", { status: nextPushStatus });
        },
      },
    });
    runningServers.push(app);
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    const port = (app.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // Verify approvalRecipientsForMailbox and watchableConnectionsForUsers directly on both IMAP and OAuth
    assert.deepEqual(
      accounts.approvalRecipientsForMailbox(`alice-imap-${suffix}`, "bob").sort(),
      ["alice", "charlie"],
    );
    assert.deepEqual(
      accounts.approvalRecipientsForMailbox("alice-oauth-SU5CT1g", "bob").sort(),
      ["alice", "charlie"],
    );
    const watchConns = accounts.watchableConnectionsForUsers(["watcher-only"]);
    assert.deepEqual(
      watchConns.map((c) => c.connectionId),
      ["watch-imap"],
    );

    const sseAlice = new SseReader(`${base}/api/mobile/events`, { "x-nx-session": aliceMob });
    const sseBob = new SseReader(`${base}/api/mobile/events`, { "x-nx-session": bobMob });
    const sseWatcher = new SseReader(`${base}/nx-inbox/api/mobile/events`, { "x-nx-session": watcherMob });

    try {
      // 1. Bearer isolation on all 5 new mobile routes (both pure Bearer and mixed Bearer + X-Nx-Session)
      for (const bearer of [bobApiToken, "reader-secret-token", "send-secret-token"]) {
        for (const [method, path] of [
          ["PUT", "/api/mobile/push/subscription"],
          ["DELETE", "/api/mobile/push/subscription"],
          ["POST", "/api/mobile/push/test"],
          ["GET", "/api/mobile/notify-preview?event=draft.prepared&id=draft_x"],
          ["GET", "/api/mobile/events"],
        ] as const) {
          const r1 = await call(app, { method, path, headers: { authorization: `Bearer ${bearer}` } });
          assert.equal(r1.status, 403, `${method} ${path} pure Bearer`);
          assert.equal(r1.body.error, "session_required");

          const r2 = await call(app, {
            method,
            path,
            headers: { authorization: `Bearer ${bearer}`, "x-nx-session": aliceMob },
          });
          assert.equal(r2.status, 403, `${method} ${path} mixed Bearer`);
          assert.equal(r2.body.error, "session_required");
        }
      }

      // 2. SSRF rejection on UnifiedPush URLs
      for (const badUrl of [
        "http://hooks.example.com/up",
        "https://127.0.0.1/up",
        "https://10.0.0.5/up",
        "https://169.254.169.254/latest/meta-data",
        "https://localhost/up",
      ]) {
        const res = await call(app, {
          method: "PUT",
          path: "/api/mobile/push/subscription",
          headers: { "x-nx-session": aliceMob },
          body: { transport: "unifiedpush", endpointOrToken: badUrl, events: ["approval.requested"] },
        });
        assert.equal(res.status, 400, `Expected SSRF block for ${badUrl}`);
        assert.ok(["https_required", "private_address_blocked"].includes(String(res.body.error)));
      }

      // 2b. Input validation rejections on PUT /api/mobile/push/subscription
      assert.equal(
        (await call(app, {
          method: "PUT",
          path: "/api/mobile/push/subscription",
          headers: { "x-nx-session": aliceMob },
          body: { transport: "sms", endpointOrToken: "12345", events: ["draft.prepared"] },
        })).status,
        400,
      );
      assert.equal(
        (await call(app, {
          method: "PUT",
          path: "/api/mobile/push/subscription",
          headers: { "x-nx-session": aliceMob },
          body: { transport: "apns_relay", endpointOrToken: "tok", events: ["bad.event"] },
        })).status,
        400,
      );
      assert.equal(
        (await call(app, {
          method: "PUT",
          path: "/api/mobile/push/subscription",
          headers: { "x-nx-session": aliceMob },
          body: {
            transport: "apns_relay",
            endpointOrToken: "tok",
            events: ["draft.prepared"],
            quietHours: { enabled: true, startHour: 25, endHour: 7, allowApprovals: true },
          },
        })).status,
        400,
      );

      // 3. Register subscriptions for Alice (UnifiedPush), Bob (FCM relay), Charlie (APNs relay), Dave (APNs relay), watcher-only (UnifiedPush for mail.received)
      const aliceTokenPlaceholder = "https://up.example.com/alice-endpoint";
      const bobPushToken = "fcm-bob-device-token";
      const charliePushToken = "apns-charlie-device-token";
      const davePushToken = "apns-dave-device-token";
      const watcherUpEndpoint = "https://up.example.com/watcher-endpoint";

      assert.equal(
        (await call(app, {
          method: "PUT",
          path: "/api/mobile/push/subscription",
          headers: { "x-nx-session": aliceMob },
          body: {
            transport: "unifiedpush",
            endpointOrToken: aliceTokenPlaceholder,
            events: ["draft.prepared", "approval.requested", "draft.expiring"],
          },
        })).status,
        200,
      );
      assert.equal(
        (await call(app, {
          method: "PUT",
          path: "/api/mobile/push/subscription",
          headers: { "x-nx-session": bobMob },
          body: {
            transport: "fcm_relay",
            endpointOrToken: bobPushToken,
            events: ["draft.prepared", "draft.expiring"],
          },
        })).status,
        200,
      );
      assert.equal(
        (await call(app, {
          method: "PUT",
          path: "/api/mobile/push/subscription",
          headers: { "x-nx-session": charlieMob },
          body: {
            transport: "apns_relay",
            endpointOrToken: charliePushToken,
            events: ["approval.requested", "draft.expiring"],
          },
        })).status,
        200,
      );
      assert.equal(
        (await call(app, {
          method: "PUT",
          path: "/api/mobile/push/subscription",
          headers: { "x-nx-session": daveMob },
          body: {
            transport: "apns_relay",
            endpointOrToken: davePushToken,
            events: ["draft.prepared", "approval.requested", "draft.expiring", "mail.received"],
          },
        })).status,
        200,
      );
      assert.equal(
        (await call(app, {
          method: "PUT",
          path: "/api/mobile/push/subscription",
          headers: { "x-nx-session": watcherMob },
          body: {
            transport: "unifiedpush",
            endpointOrToken: watcherUpEndpoint,
            events: ["mail.received"],
          },
        })).status,
        200,
      );

      // Verify SSE initial ready events arrive
      const aliceReady = await sseAlice.nextEvent((e) => e.event === "ready");
      assert.equal(aliceReady.data.ok, true);
      const bobReady = await sseBob.nextEvent((e) => e.event === "ready");
      assert.equal(bobReady.data.ok, true);
      const watcherReady = await sseWatcher.nextEvent((e) => e.event === "ready");
      assert.equal(watcherReady.data.ok, true);

      // 4. Cross-person MCP prepare_draft by Bob on Alice's IMAP mailbox
      const secretSubject = "SECRET-SUBJECT-DO-NOT-LEAK-IN-PUSH-0123456789012345678901234567890123456789";
      const secretBody = "SECRET-BODY-DO-NOT-LEAK-IN-PUSH-OR-PREVIEW";
      const mcpDraft = await mcpCall(app, bobApiToken, "prepare_draft", {
        mailboxId: `alice-imap-${suffix}`,
        to: ["partner@example.test"],
        subject: secretSubject,
        text: secretBody,
        idempotency_key: "bob-idem-1",
      });
      assert.equal(mcpDraft.status, 200, JSON.stringify(mcpDraft.body));
      const draftId = String(mcpDraft.body.result.structuredContent.draftId);
      assert.ok(draftId.startsWith("draft_"));

      // Bob gets draft.prepared push + SSE; Alice (owner, 0 grant rows!) & Charlie (confirm) get approval.requested; Dave (read) gets ZERO!
      const bobSsePrepared = await sseBob.nextEvent((e) => e.event === "draft.prepared");
      assert.equal(bobSsePrepared.data.resourceId, draftId);
      const aliceSseApproval = await sseAlice.nextEvent((e) => e.event === "approval.requested");
      assert.equal(aliceSseApproval.data.resourceId, draftId);

      const batch1 = outboundBodies.splice(0, outboundBodies.length);
      assert.deepEqual(
        batch1.map((b) => ({ url: b.url, token: b.headers["x-nx-push-token"], event: b.json.event })).sort((a, b) => (a.token ?? a.url).localeCompare(b.token ?? b.url)),
        [
          { url: "https://relay.example.com/push", token: charliePushToken, event: "approval.requested" },
          { url: "https://relay.example.com/push", token: bobPushToken, event: "draft.prepared" },
          { url: aliceTokenPlaceholder, token: undefined, event: "approval.requested" },
        ],
      );
      // Dave must NOT receive anything
      assert.equal(batch1.some((b) => b.headers["x-nx-push-token"] === davePushToken), false);

      // 5. Idempotency-Key replay on MCP prepare_draft & REST POST /api/mail/drafts sends ZERO duplicate notifications
      const mcpReplay = await mcpCall(app, bobApiToken, "prepare_draft", {
        mailboxId: `alice-imap-${suffix}`,
        to: ["partner@example.test"],
        subject: secretSubject,
        text: secretBody,
        idempotency_key: "bob-idem-1",
      });
      assert.equal(mcpReplay.body.result.structuredContent.draftId, draftId);
      assert.equal(outboundBodies.length, 0);

      // Web POST /api/mail/drafts + replay
      const webCreated = await call(app, {
        method: "POST",
        path: "/api/mail/drafts",
        headers: { "x-nx-session": bobMob, "idempotency-key": "web-idem-1" },
        body: {
          mailboxId: `alice-imap-${suffix}`,
          to: ["partner@example.test"],
          subject: "Web Draft Subject",
          text: "Web draft body",
        },
      });
      assert.equal(webCreated.status, 201);
      // Web source does NOT fire draft.prepared, only approval.requested to Alice & Charlie
      const batchWeb = outboundBodies.splice(0, outboundBodies.length);
      assert.equal(batchWeb.length, 2);
      assert.equal(batchWeb.every((b) => b.json.event === "approval.requested"), true);

      const webReplay = await call(app, {
        method: "POST",
        path: "/api/mail/drafts",
        headers: { "x-nx-session": bobMob, "idempotency-key": "web-idem-1" },
        body: {
          mailboxId: `alice-imap-${suffix}`,
          to: ["partner@example.test"],
          subject: "Web Draft Subject",
          text: "Web draft body",
        },
      });
      assert.equal(webReplay.status, 201);
      assert.equal(webReplay.body.draftId, webCreated.body.draftId);
      assert.equal(outboundBodies.length, 0);

      // 6. GET /api/mobile/notify-preview checks permissions, sanitizes body, truncates subject to 60 chars ONLY with includeSubject=1, and writes ZERO message_read audit rows
      const previewNoSubject = await call(app, {
        path: `/api/mobile/notify-preview?event=approval.requested&id=${encodeURIComponent(draftId)}`,
        headers: { "x-nx-session": aliceMob },
      });
      assert.equal(previewNoSubject.status, 200);
      assert.equal("subjectPreview" in previewNoSubject.body, false);
      assert.equal(JSON.stringify(previewNoSubject.body).includes(secretSubject), false);
      assert.equal(JSON.stringify(previewNoSubject.body).includes(secretBody), false);

      const previewWithSubject = await call(app, {
        path: `/api/mobile/notify-preview?event=approval.requested&id=${encodeURIComponent(draftId)}&includeSubject=1`,
        headers: { "x-nx-session": charlieMob },
      });
      assert.equal(previewWithSubject.status, 200);
      assert.ok(typeof previewWithSubject.body.subjectPreview === "string");
      assert.ok(previewWithSubject.body.subjectPreview.length <= 60);
      assert.equal(JSON.stringify(previewWithSubject.body).includes(secretBody), false);

      // Dave (read-only grant) cannot preview draft
      assert.equal(
        (await call(app, {
          path: `/api/mobile/notify-preview?event=approval.requested&id=${encodeURIComponent(draftId)}`,
          headers: { "x-nx-session": daveMob },
        })).status,
        403,
      );

      // Seed cache via search (without calling read!) and verify mail.received notify-preview writes 0 message_read audit rows
      fakeInboxByPrefix.set("watch-imap", [
        {
          id: "watch-imap-msg-old",
          mailboxId: watchInboxId,
          subject: "Old mail before watcher",
          from: "old@example.test",
          receivedAt: "2026-12-13T09:00:00.000Z",
          labels: ["INBOX"],
        },
        {
          id: "watch-imap-msg-new",
          mailboxId: watchInboxId,
          subject: "INBOX-SECRET-SUBJECT-01234567890123456789012345678901234567890123456789",
          from: "vip@partner.example",
          receivedAt: "2026-12-13T10:05:00.000Z",
          labels: ["INBOX"],
          unread: true,
        },
      ]);
      const searchSeed = await call(app, {
        path: "/api/mail/search?query=",
        headers: { "x-nx-session": watcherMob },
      });
      assert.equal(searchSeed.status, 200);

      const auditDbBefore = new Database(auditPath);
      const beforeReads = (auditDbBefore.prepare("SELECT COUNT(*) AS c FROM audit WHERE action = 'message_read'").get() as { c: number }).c;
      auditDbBefore.close();

      const mailPreview = await call(app, {
        path: `/api/mobile/notify-preview?event=mail.received&id=watch-imap-msg-new&includeSubject=1`,
        headers: { "x-nx-session": watcherMob },
      });
      assert.equal(mailPreview.status, 200);
      assert.match(String(mailPreview.body.title), /vip@partner\.example/);
      assert.ok(String(mailPreview.body.subjectPreview).length <= 60);

      // Unrelated user Bob cannot probe watcher-only's message preview
      assert.equal(
        (await call(app, {
          path: `/api/mobile/notify-preview?event=mail.received&id=watch-imap-msg-new`,
          headers: { "x-nx-session": bobMob },
        })).status,
        404,
      );

      const auditDbAfter = new Database(auditPath);
      const afterReads = (auditDbAfter.prepare("SELECT COUNT(*) AS c FROM audit WHERE action = 'message_read'").get() as { c: number }).c;
      auditDbAfter.close();
      assert.equal(afterReads, beforeReads);

      // 7. MailWatcher union: watcher-only has 0 webhooks, active mail.received mobile push -> receives mail.received push on new mail
      assert.ok(hooks.watcher, "MailWatcher should be initialized");
      await hooks.watcher.reconcileConnection("watch-imap");
      const firstMailSse = await sseWatcher.nextEvent((e) => e.event === "mail.received");
      assert.equal(firstMailSse.data.resourceId, "watch-imap-msg-new");
      const firstMailPush = outboundBodies.splice(0, outboundBodies.length);
      assert.equal(firstMailPush.length, 1);
      assert.equal(firstMailPush[0].json.resourceId, "watch-imap-msg-new");

      fakeInboxByPrefix.set("watch-imap", [
        ...(fakeInboxByPrefix.get("watch-imap") ?? []),
        {
          id: "watch-imap-msg-live-2",
          mailboxId: watchInboxId,
          subject: "LIVE-SECRET-INCOMING-SUBJECT",
          from: "ceo@partner.example",
          receivedAt: "2026-12-13T10:10:00.000Z",
          labels: ["INBOX"],
          unread: true,
        },
      ]);
      await hooks.watcher.reconcileConnection("watch-imap");
      const watcherSseMail = await sseWatcher.nextEvent((e) => e.event === "mail.received");
      assert.equal(watcherSseMail.data.resourceId, "watch-imap-msg-live-2");
      const mailPushBatch = [...firstMailPush, ...outboundBodies.splice(0, outboundBodies.length)];
      assert.equal(mailPushBatch.length, 2);
      assert.equal(mailPushBatch[1].url, watcherUpEndpoint);
      assert.equal(mailPushBatch[1].json.event, "mail.received");
      assert.equal(mailPushBatch[1].json.resourceId, "watch-imap-msg-live-2");
      assert.equal(mailPushBatch[1].rawBody.includes("LIVE-SECRET-INCOMING-SUBJECT"), false);
      assert.equal(mailPushBatch[1].rawBody.includes("ceo@partner.example"), false);

      // 7b. prepare_calendar_reply emits draft.prepared + approval.requested once and skips on replay
      const currentReadImpl = ImapSmtpProvider.prototype.read;
      ImapSmtpProvider.prototype.read = async () => ({
        id: "alice-imap-msg-cal-1",
        mailboxId: `alice-imap-${suffix}`,
        subject: "Calendar Invite Subject",
        from: "organizer@example.test",
        to: ["alice@example.test"],
        receivedAt: "2026-12-13T10:00:00.000Z",
        labels: ["INBOX"],
        text: "Meeting invite",
        calendar: {
          uid: "cal-uid-1",
          method: "REQUEST",
          summary: "Architecture Sync",
          organizer: "organizer@example.test",
          attendee: "alice@example.test",
          start: "2026-12-14T10:00:00Z",
          end: "2026-12-14T11:00:00Z",
        },
      });
      let calPushBatch: typeof outboundBodies = [];
      try {
        const calDraft = await mcpCall(app, bobApiToken, "prepare_calendar_reply", {
          messageId: "alice-imap-msg-cal-1",
          mailboxId: `alice-imap-${suffix}`,
          response: "accept",
          idempotency_key: "cal-idem-1",
        });
        assert.equal(calDraft.status, 200, JSON.stringify(calDraft.body));
        const calDraftId = String(calDraft.body.result.structuredContent.draftId);
        calPushBatch = outboundBodies.splice(0, outboundBodies.length);
        assert.equal(calPushBatch.length, 3); // draft.prepared (Bob) + approval.requested (Alice + Charlie)
        assert.equal(calPushBatch.some((b) => b.json.event === "draft.prepared" && b.json.resourceId === calDraftId), true);
        assert.equal(calPushBatch.filter((b) => b.json.event === "approval.requested" && b.json.resourceId === calDraftId).length, 2);

        const calReplay = await mcpCall(app, bobApiToken, "prepare_calendar_reply", {
          messageId: "alice-imap-msg-cal-1",
          mailboxId: `alice-imap-${suffix}`,
          response: "accept",
          idempotency_key: "cal-idem-1",
        });
        assert.equal(calReplay.body.result.structuredContent.draftId, calDraftId);
        assert.equal(outboundBodies.length, 0);
      } finally {
        ImapSmtpProvider.prototype.read = currentReadImpl;
      }

      // 8. 60s draft.expiring scanner dispatches once and never double-notifies
      assert.ok(hooks.scanExpiring, "expiring scanner hook should be wired");
      clock = new Date(Date.parse(String(mcpDraft.body.result.structuredContent.expiresAt)) - 3 * 60 * 1000);
      const scannedCount = await hooks.scanExpiring();
      assert.equal(scannedCount, 3); // draftId + webCreated + calDraftId
      const expiringBatch = outboundBodies.splice(0, outboundBodies.length);
      assert.equal(expiringBatch.some((b) => b.json.event === "draft.expiring" && b.json.resourceId === draftId), true);
      // Re-scan emits zero
      assert.equal(await hooks.scanExpiring(), 0);
      assert.equal(outboundBodies.length, 0);

      // 9. Verify EVERY outbound HTTP push body across the whole test contains ZERO leaked subject/text/from/to/ownerEmail/tokens
      const allForbiddenStrings = [
        secretSubject,
        secretBody,
        "Web Draft Subject",
        "Web draft body",
        "LIVE-SECRET-INCOMING-SUBJECT",
        "INBOX-SECRET-SUBJECT-01234567890123456789012345678901234567890123456789",
        "vip@partner.example",
        "partner@example.test",
        "ceo@partner.example",
        "alice@example.test",
        aliceMob,
        bobMob,
        charlieMob,
        daveMob,
        watcherMob,
        bobApiToken,
        aliceApiToken,
        bobPushToken,
        charliePushToken,
        davePushToken,
      ];
      // Re-run a test push so we verify test push body as well
      const testPush = await call(app, {
        method: "POST",
        path: "/api/mobile/push/test",
        headers: { "x-nx-session": bobMob },
      });
      assert.equal(testPush.status, 200);
      assert.equal(testPush.body.ok, true);

      const inspectBodies = [...batch1, ...batchWeb, ...mailPushBatch, ...calPushBatch, ...expiringBatch, ...outboundBodies];
      for (const item of inspectBodies) {
        assert.ok(Buffer.byteLength(item.rawBody, "utf8") <= MAX_ZERO_BODY_PUSH_BYTES);
        for (const forbiddenKey of ["subject", "text", "from", "to", "ownerEmail", "attachments", "token", "endpointOrToken"]) {
          assert.equal(forbiddenKey in item.json, false, `forbidden key ${forbiddenKey} leaked in ${item.rawBody}`);
        }
        for (const secret of allForbiddenStrings) {
          assert.equal(item.rawBody.includes(secret), false, `secret leaked in push JSON: ${secret}`);
        }
      }
      outboundBodies.length = 0;

      // 10. 410 from upstream deletes subscription
      nextPushStatus = 410;
      const goneTest = await call(app, {
        method: "POST",
        path: "/api/mobile/push/test",
        headers: { "x-nx-session": daveMob },
      });
      assert.equal(goneTest.status, 200);
      assert.equal(goneTest.body.deleted, true);
      nextPushStatus = 200;
      const after410 = await call(app, {
        method: "POST",
        path: "/api/mobile/push/test",
        headers: { "x-nx-session": daveMob },
      });
      assert.equal(after410.status, 404);

      // 11. Session refresh + revocation + mobile logout + password reset cascade deletion
      const authDbCheck = new Database(authPath);
      const countSubs = (userId: string) =>
        (authDbCheck.prepare("SELECT COUNT(*) AS c FROM mobile_push_subscriptions WHERE user_id = ?").get(userId) as { c: number }).c;

      assert.equal(countSubs("charlie"), 1);
      const refreshedCharlie = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/refresh",
        headers: { "x-nx-session": charlieMob },
      });
      assert.equal(refreshedCharlie.status, 200);
      const charlieMob2 = String(refreshedCharlie.body.sessionToken);
      assert.equal(
        (await call(app, {
          method: "DELETE",
          path: "/api/account/sessions/sess_charlie_1",
          headers: { "x-nx-session": charlieMob2 },
        })).status,
        200,
      );
      assert.equal(countSubs("charlie"), 0);

      // Mobile logout deletes Bob's push subscription
      assert.equal(countSubs("bob"), 1);
      assert.equal(
        (await call(app, {
          method: "POST",
          path: "/api/auth/mobile/logout",
          headers: { "x-nx-session": bobMob },
        })).status,
        200,
      );
      assert.equal(countSubs("bob"), 0);

      // Password reset deletes ALL subscriptions for Alice
      assert.equal(countSubs("alice"), 1);
      const forgot = await call(app, {
        method: "POST",
        path: "/api/auth/forgot",
        body: { email: "alice@example.test" },
      });
      assert.equal(forgot.status, 200);
      const reset = await call(app, {
        method: "POST",
        path: "/api/auth/reset",
        body: { email: "alice@example.test", code: forgot.body.testCode, password: "new-password-123" },
      });
      assert.equal(reset.status, 200);
      assert.equal(countSubs("alice"), 0);

      // DELETE /api/mobile/push/subscription deletes watcher-only subscription
      assert.equal(countSubs("watcher-only"), 1);
      const delSub = await call(app, {
        method: "DELETE",
        path: "/api/mobile/push/subscription",
        headers: { "x-nx-session": watcherMob },
      });
      assert.equal(delSub.status, 200);
      assert.equal(delSub.body.deleted, true);
      assert.equal(countSubs("watcher-only"), 0);
      authDbCheck.close();
    } finally {
      sseAlice.close();
      sseBob.close();
      sseWatcher.close();
      app.close();
    }
  });

  test("MobileEventHub tracks connected users, rotates/disconnects session hashes, and notifies on 0<->1 transitions", async () => {
    let changes = 0;
    const hub = new MobileEventHub({
      maxStreamsPerUser: 2,
      heartbeatIntervalMs: 60_000,
      onConnectionsChanged: () => {
        changes += 1;
      },
    });
    const makeMock = () => {
      const listeners = new Map<string, Array<() => void>>();
      let ended = false;
      const req = {
        headers: {},
        setTimeout: () => {},
        socket: { setTimeout: () => {} },
        once: (ev: string, fn: () => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
          return req;
        },
        off: () => req,
      } as unknown as IncomingMessage;
      const res = {
        writableEnded: false,
        destroyed: false,
        setTimeout: () => {},
        writeHead: () => res,
        write: () => true,
        end: () => {
          ended = true;
          (res as { writableEnded: boolean }).writableEnded = true;
          for (const fn of listeners.get("close") ?? []) fn();
        },
        once: () => res,
        off: () => res,
      } as unknown as ServerResponse;
      return { req, res, isEnded: () => ended };
    };

    const s1 = makeMock();
    const s2 = makeMock();
    hub.attach("u1", s1.req, s1.res, { sessionTokenHash: "hash-1" });
    assert.equal(changes, 1);
    assert.deepEqual(hub.listConnectedUserIds(), ["u1"]);

    hub.attach("u1", s2.req, s2.res, { sessionTokenHash: "hash-2" });
    assert.equal(changes, 1);

    hub.rotateSessionHash("hash-1", "hash-1-rot");
    assert.equal(hub.disconnectSession("hash-1"), 0);
    assert.equal(hub.disconnectSession("hash-1-rot"), 1);
    assert.equal(s1.isEnded(), true);
    assert.equal(s2.isEnded(), false);
    assert.equal(changes, 1);

    assert.equal(hub.disconnectUser("u1"), 1);
    assert.equal(s2.isEnded(), true);
    assert.equal(changes, 2);
    assert.deepEqual(hub.listConnectedUserIds(), []);

    // Replacement eviction at maxStreamsPerUser=1 keeps user connected without spurious 1->0->1
    const singleHub = new MobileEventHub({
      maxStreamsPerUser: 1,
      heartbeatIntervalMs: 60_000,
      onConnectionsChanged: () => {
        changes += 1;
      },
    });
    const r1 = makeMock();
    const r2 = makeMock();
    singleHub.attach("u2", r1.req, r1.res, { sessionTokenHash: "h-r1" });
    assert.equal(changes, 3);
    singleHub.attach("u2", r2.req, r2.res, { sessionTokenHash: "h-r2" });
    assert.equal(r1.isEnded(), true);
    assert.equal(singleHub.streamCount("u2"), 1);
    assert.deepEqual(singleHub.listConnectedUserIds(), ["u2"]);
    assert.equal(changes, 3);
    singleHub.closeAll();
    assert.equal(changes, 4);
  });

  test("SSE mail.received is decoupled from push subscriptions, draft.sent/rejected fan out, session revocation/rotation closes SSE, and setMailboxGrant invalidates cache & watcher", async () => {
    const db = new Database(authPath);
    db.exec(`
      DELETE FROM access_tokens;
      DELETE FROM mailbox_grants;
      DELETE FROM user_mailboxes;
      DELETE FROM user_oauth_connections;
      DELETE FROM sessions;
      DELETE FROM users;
    `);
    const nowIso = "2026-12-14T10:00:00.000Z";
    const insertUser = db.prepare(
      "INSERT INTO users (id, email, password_hash, verified, created_at, role) VALUES (?, ?, ?, 1, ?, ?)",
    );
    for (const [id, email, role] of [
      ["alice", "alice@example.test", "admin"],
      ["bob", "bob@example.test", "member"],
      ["charlie", "charlie@example.test", "approver"],
      ["dave", "dave@example.test", "member"],
      ["sse-only", "sse-only@example.test", "member"],
    ] as const) {
      insertUser.run(id, email, "", nowIso, role);
    }
    const insertSession = db.prepare(
      "INSERT INTO sessions (token_hash, user_id, expires_at, client_type, session_id, platform, created_at) VALUES (?, ?, ?, 'mobile', ?, 'ios', ?)",
    );
    const aliceMob = "nxs_waveb_alice_1";
    const bobMob = "nxs_waveb_bob_1";
    const charlieMob = "nxs_waveb_charlie_1";
    const daveMob = "nxs_waveb_dave_1";
    const sseOnlyMob = "nxs_waveb_sseonly_1";
    const expiresFuture = Date.now() + 86_400_000;
    insertSession.run(sha256Hex(aliceMob), "alice", expiresFuture, "sess_wb_alice", nowIso);
    insertSession.run(sha256Hex(bobMob), "bob", expiresFuture, "sess_wb_bob", nowIso);
    insertSession.run(sha256Hex(charlieMob), "charlie", expiresFuture, "sess_wb_charlie", nowIso);
    insertSession.run(sha256Hex(daveMob), "dave", expiresFuture, "sess_wb_dave", nowIso);
    insertSession.run(sha256Hex(sseOnlyMob), "sse-only", expiresFuture, "sess_wb_sse", nowIso);

    db.prepare(
      "INSERT INTO user_mailboxes (id, user_id, address, host, port, username, secret, created_at, enabled, status, smtp_host, smtp_port, smtp_username) VALUES (?, ?, ?, ?, 993, ?, ?, ?, 1, 'connected', ?, 465, ?)",
    ).run("alice-imap", "alice", "alice@example.test", "imap.alice.test", "alice", encryptCred("pw"), nowIso, "smtp.alice.test", "alice");
    db.prepare(
      "INSERT INTO user_mailboxes (id, user_id, address, host, port, username, secret, created_at, enabled, status) VALUES (?, ?, ?, ?, 993, ?, ?, ?, 1, 'connected')",
    ).run("sse-imap", "sse-only", "sse@example.test", "imap.sse.test", "sse", encryptCred("pw"), nowIso);
    db.prepare("INSERT INTO mailbox_grants (user_id, mailbox_id, level) VALUES ('bob', 'alice-imap', 'draft')").run();
    db.prepare("INSERT INTO mailbox_grants (user_id, mailbox_id, level) VALUES ('charlie', 'alice-imap', 'confirm')").run();
    db.prepare("INSERT INTO mailbox_grants (user_id, mailbox_id, level) VALUES ('dave', 'alice-imap', 'read')").run();
    const bobApiToken = "nxi_waveb_bob_api";
    db.prepare(
      "INSERT INTO access_tokens (id, user_id, name, profile, mailbox_ids, token_hash, created_at) VALUES ('tok_wb_bob', 'bob', 'bob-draft', 'draft', ?, ?, ?)",
    ).run(JSON.stringify(["alice-imap"]), sha256Hex(bobApiToken), nowIso);
    db.close();

    const sseInboxId = `sse-imap-${suffix}`;
    const aliceInboxId = `alice-imap-${suffix}`;
    fakeInboxByPrefix.set("sse-imap", [
      {
        id: "sse-imap-msg-old",
        mailboxId: sseInboxId,
        subject: "Initial",
        from: "init@example.test",
        receivedAt: "2026-12-14T09:00:00.000Z",
        labels: ["INBOX"],
      },
    ]);
    fakeInboxByPrefix.set("alice-imap", [
      {
        id: "alice-imap-msg-1",
        mailboxId: aliceInboxId,
        subject: "Alice Initial",
        from: "sender@example.test",
        receivedAt: "2026-12-14T09:00:00.000Z",
        labels: ["INBOX"],
      },
    ]);

    const sentPayloads: OutgoingMail[] = [];
    const smtpFactory: SmtpTransportFactory = () => async (mail) => {
      sentPayloads.push(mail);
      return { providerMessageId: `smtp-wb-${sentPayloads.length}` };
    };
    const pushRequests: string[] = [];
    const watcherHooks: { watcher: MailWatcher | null } = { watcher: null };
    const prevDryRun = process.env.NX_INBOX_SEND_DRY_RUN;
    process.env.NX_INBOX_PUSH_RELAY_URL = "https://relay.example.com/push";
    const app = await createApp({
      smtpTransportFactory: smtpFactory,
      enableMailWatcher: true,
      mailWatcherOptions: {
        enableImapIdle: false,
        imapFallbackIntervalMs: 600_000,
        oauthPollIntervalMs: 600_000,
        onReady: (w) => {
          watcherHooks.watcher = w;
        },
      },
      mobilePushDeliverOptions: {
        lookup: publicLookup,
        fetchImpl: async (_url, init) => {
          pushRequests.push(String(init?.body ?? ""));
          return new Response("ok", { status: 200 });
        },
      },
    });
    runningServers.push(app);
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    const port = (app.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // Wait for watcher to seed initial empty targets
    assert.ok(watcherHooks.watcher);
    const sseOnly = new SseReader(`${base}/api/mobile/events`, { "x-nx-session": sseOnlyMob });
    const sseAlice = new SseReader(`${base}/api/mobile/events`, { "x-nx-session": aliceMob });
    const sseBob = new SseReader(`${base}/api/mobile/events`, { "x-nx-session": bobMob });
    const sseCharlie = new SseReader(`${base}/api/mobile/events`, { "x-nx-session": charlieMob });
    const sseDave = new SseReader(`${base}/api/mobile/events`, { "x-nx-session": daveMob });

    try {
      await sseOnly.nextEvent((e) => e.event === "ready");
      await sseAlice.nextEvent((e) => e.event === "ready");
      await sseBob.nextEvent((e) => e.event === "ready");
      await sseCharlie.nextEvent((e) => e.event === "ready");
      await sseDave.nextEvent((e) => e.event === "ready");

      // 1. SSE-only user (zero push subscriptions!) receives mail.received over SSE and triggers zero OS pushes
      await watcherHooks.watcher!.reconcileConnection("sse-imap");
      fakeInboxByPrefix.set("sse-imap", [
        ...(fakeInboxByPrefix.get("sse-imap") ?? []),
        {
          id: "sse-imap-msg-2",
          mailboxId: sseInboxId,
          subject: "SSE Only New Mail",
          from: "news@example.test",
          receivedAt: "2026-12-14T10:05:00.000Z",
          labels: ["INBOX"],
          unread: true,
        },
      ]);
      await watcherHooks.watcher!.reconcileConnection("sse-imap");
      const sseMail = await sseOnly.nextEvent((e) => e.event === "mail.received");
      assert.equal(sseMail.data.resourceId, "sse-imap-msg-2");
      assert.equal(pushRequests.length, 0);

      // 2. draft.rejected SSE event delivered to owner + confirm grantees, not read-only Dave
      const d1 = await mcpCall(app, bobApiToken, "prepare_draft", {
        mailboxId: aliceInboxId,
        to: ["partner@example.test"],
        subject: "Reject SSE Test",
        text: "Reject body",
        idempotency_key: "wb-rej-1",
      });
      const draft1Id = String(d1.body.result.structuredContent.draftId);
      assert.equal(
        (await call(app, {
          method: "POST",
          path: `/api/mail/drafts/${draft1Id}/reject`,
          headers: { "x-nx-session": charlieMob },
          body: { reason: "wrong_recipient" },
        })).status,
        200,
      );
      assert.equal((await sseAlice.nextEvent((e) => e.event === "draft.rejected" && e.data.resourceId === draft1Id)).data.resourceId, draft1Id);
      assert.equal((await sseBob.nextEvent((e) => e.event === "draft.rejected" && e.data.resourceId === draft1Id)).data.resourceId, draft1Id);
      assert.equal((await sseCharlie.nextEvent((e) => e.event === "draft.rejected" && e.data.resourceId === draft1Id)).data.resourceId, draft1Id);

      // 3. draft.sent emitted ONLY on real send (not dry-run or replay) to owner + confirm grantees
      const d2 = await mcpCall(app, bobApiToken, "prepare_draft", {
        mailboxId: aliceInboxId,
        to: ["partner@example.test"],
        subject: "Sent SSE Test",
        text: "Sent body",
        idempotency_key: "wb-sent-1",
      });
      const draft2Id = String(d2.body.result.structuredContent.draftId);
      const dryRes = await call(app, {
        method: "POST",
        path: `/api/mail/drafts/${draft2Id}/send`,
        headers: { "x-nx-session": aliceMob },
        body: { confirmed: true, dryRun: true },
      });
      assert.equal(dryRes.status, 200);
      assert.equal(dryRes.body.dryRun, true);
      assert.equal(sseAlice.hasEvent((e) => e.event === "draft.sent"), false);

      process.env.NX_INBOX_SEND_DRY_RUN = "false";
      const realRes = await call(app, {
        method: "POST",
        path: `/api/mail/drafts/${draft2Id}/send`,
        headers: { "x-nx-session": charlieMob },
        body: { confirmed: true },
      });
      assert.equal(realRes.status, 200, JSON.stringify(realRes.body));
      assert.equal(realRes.body.sent, true);
      assert.equal((await sseAlice.nextEvent((e) => e.event === "draft.sent" && e.data.resourceId === draft2Id)).data.resourceId, draft2Id);
      assert.equal((await sseBob.nextEvent((e) => e.event === "draft.sent" && e.data.resourceId === draft2Id)).data.resourceId, draft2Id);
      assert.equal((await sseCharlie.nextEvent((e) => e.event === "draft.sent" && e.data.resourceId === draft2Id)).data.resourceId, draft2Id);

      // Replay must not emit a duplicate draft.sent
      const replayRes = await call(app, {
        method: "POST",
        path: `/api/mail/drafts/${draft2Id}/send`,
        headers: { "x-nx-session": charlieMob },
        body: { confirmed: true },
      });
      assert.equal(replayRes.status, 200);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(sseAlice.hasEvent((e) => e.event === "draft.sent"), false);
      assert.equal(sseDave.hasEvent((e) => e.event === "draft.rejected" || e.event === "draft.sent"), false);

      // 4. setMailboxGrant revocation invalidates MailCache for that user+connection and stops MailWatcher SSE delivery
      await watcherHooks.watcher!.reconcileConnection("alice-imap");
      const cachedSearch = await call(app, {
        path: `/api/mail/search?query=&mailboxId=${encodeURIComponent(aliceInboxId)}`,
        headers: { "x-nx-session": daveMob },
      });
      assert.equal(cachedSearch.status, 200);
      const cacheDbBefore = new Database(cachePath);
      const daveCachedBefore = (
        cacheDbBefore
          .prepare("SELECT COUNT(*) AS c FROM cached_messages WHERE owner_key='dave' AND connection_id='alice-imap'")
          .get() as { c: number }
      ).c;
      cacheDbBefore.close();
      assert.ok(daveCachedBefore > 0);

      // Revoke Dave's grant via Web session
      const grantDb = new Database(authPath);
      const aliceWebTok = "web-alice-grant-tok";
      grantDb.prepare("INSERT INTO sessions (token_hash, user_id, expires_at, client_type, session_id, platform, created_at) VALUES (?, 'alice', ?, 'web', 'sess_wb_alice_web', 'web', ?)").run(
        sha256Hex(aliceWebTok),
        expiresFuture,
        nowIso,
      );
      grantDb.close();
      const revokeGrant = await call(app, {
        method: "POST",
        path: "/api/account/grants",
        headers: { cookie: `nx_inbox_session=${aliceWebTok}` },
        body: { userId: "dave", mailboxId: "alice-imap", level: "none" },
      });
      assert.equal(revokeGrant.status, 200);

      const cacheDbAfter = new Database(cachePath);
      const daveCachedAfter = (
        cacheDbAfter
          .prepare("SELECT COUNT(*) AS c FROM cached_messages WHERE owner_key='dave' AND connection_id='alice-imap'")
          .get() as { c: number }
      ).c;
      cacheDbAfter.close();
      assert.equal(daveCachedAfter, 0);

      // New mail on alice-imap reaches Alice (SSE) but NOT Dave (revoked)
      fakeInboxByPrefix.set("alice-imap", [
        ...(fakeInboxByPrefix.get("alice-imap") ?? []),
        {
          id: "alice-imap-msg-2",
          mailboxId: aliceInboxId,
          subject: "After Revoke",
          from: "sender@example.test",
          receivedAt: "2026-12-14T10:10:00.000Z",
          labels: ["INBOX"],
          unread: true,
        },
      ]);
      await watcherHooks.watcher!.reconcileConnection("alice-imap");
      const aliceNewMail = await sseAlice.nextEvent((e) => e.event === "mail.received" && e.data.resourceId === "alice-imap-msg-2");
      assert.equal(aliceNewMail.data.resourceId, "alice-imap-msg-2");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(sseDave.hasEvent((e) => e.event === "mail.received"), false);

      // 5. Refresh rotates SSE session hash so revoking the rotated session closes the open SSE stream
      const refreshedBob = await call(app, {
        method: "POST",
        path: "/api/auth/mobile/refresh",
        headers: { "x-nx-session": bobMob },
      });
      assert.equal(refreshedBob.status, 200);
      const bobMob2 = String(refreshedBob.body.sessionToken);
      assert.equal(
        (await call(app, {
          method: "DELETE",
          path: "/api/account/sessions/sess_wb_bob",
          headers: { "x-nx-session": bobMob2 },
        })).status,
        200,
      );
      await sseBob.waitClosed();

      // Password reset closes Alice's SSE stream immediately
      const forgotAlice = await call(app, {
        method: "POST",
        path: "/api/auth/forgot",
        body: { email: "alice@example.test" },
      });
      assert.equal(
        (await call(app, {
          method: "POST",
          path: "/api/auth/reset",
          body: { email: "alice@example.test", code: forgotAlice.body.testCode, password: "new-alice-pass-1" },
        })).status,
        200,
      );
      await sseAlice.waitClosed();

      // 6. SSE session revocation still disconnects when mobilePushStore is null
      const appNoPush = await createApp({ mobilePushStore: null });
      runningServers.push(appNoPush);
      await new Promise<void>((resolve) => appNoPush.listen(0, "127.0.0.1", resolve));
      const noPushPort = (appNoPush.address() as { port: number }).port;
      const sseCharNoPush = new SseReader(`http://127.0.0.1:${noPushPort}/api/mobile/events`, {
        "x-nx-session": charlieMob,
      });
      try {
        await sseCharNoPush.nextEvent((e) => e.event === "ready");
        assert.equal(
          (await call(appNoPush, {
            method: "POST",
            path: "/api/auth/mobile/logout",
            headers: { "x-nx-session": charlieMob },
          })).status,
          200,
        );
        await sseCharNoPush.waitClosed();
      } finally {
        sseCharNoPush.close();
        appNoPush.close();
      }
    } finally {
      if (prevDryRun === undefined) delete process.env.NX_INBOX_SEND_DRY_RUN;
      else process.env.NX_INBOX_SEND_DRY_RUN = prevDryRun;
      sseOnly.close();
      sseAlice.close();
      sseBob.close();
      sseCharlie.close();
      sseDave.close();
      app.close();
    }
  });
});
