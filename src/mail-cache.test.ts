import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { MailCache } from "./mail-cache.js";
import {
  ProviderRegistry,
  type Mailbox,
  type Message,
  type MessageSummary,
  type OrganizeAction,
  type OrganizeOptions,
  type Provider,
  type ProviderKind,
  type SearchOptions,
} from "./providers.js";

process.env.NX_INBOX_API_TOKEN = "cache-test-read";
const { createApp } = await import("./server.js");

class MockRemoteProvider implements Provider {
  readonly searchCalls: Array<{ query: string; mailboxId?: string; options?: SearchOptions }> = [];
  listCalls = 0;
  readCalls = 0;
  threadCalls = 0;
  messages: MessageSummary[];
  private readonly mailboxId: string;
  private readonly connectionId: string;
  delayMs = 0;

  constructor(
    readonly kind: ProviderKind,
    connectionId: string,
    messages: MessageSummary[],
  ) {
    this.connectionId = connectionId;
    this.mailboxId = `${connectionId}-SU5CT1g`;
    this.messages = messages.map((m) => ({ ...m, mailboxId: m.mailboxId || this.mailboxId }));
  }

  cacheConnectionId(): string {
    return this.connectionId;
  }

  defaultMailboxId(): string {
    return this.mailboxId;
  }

  matchesMailbox(mailboxId: string): boolean {
    return mailboxId.startsWith(`${this.connectionId}-`);
  }

  async listMailboxes(): Promise<Mailbox[]> {
    this.listCalls += 1;
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    return [
      {
        id: this.mailboxId,
        displayName: "INBOX",
        address: `${this.kind}@example.test`,
        provider: this.kind,
        status: "connected",
        connectionId: this.connectionId,
        folderRole: "inbox",
      },
    ];
  }

  async search(query: string, mailboxId?: string, options?: SearchOptions): Promise<MessageSummary[]> {
    this.searchCalls.push({ query, mailboxId, options });
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    const sinceMs = options?.since?.getTime();
    const beforeMs = options?.before?.getTime();
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    let filtered = this.messages.filter((m) => {
      const at = Date.parse(m.receivedAt);
      if (sinceMs !== undefined && at < sinceMs) return false;
      if (beforeMs !== undefined && at >= beforeMs) return false;
      if (terms.length) {
        const hay = `${m.subject} ${m.from} ${options?.includeBody ? "body-secret-token" : ""}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) return false;
      }
      return true;
    });
    filtered = filtered.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
    if (options?.limit) {
      filtered = filtered.slice(0, options.limit);
    }
    return filtered;
  }

  async read(messageId: string): Promise<Message | null> {
    this.readCalls += 1;
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    const found = this.messages.find((m) => m.id === messageId);
    if (!found) return null;
    return { ...found, to: [`${this.kind}@example.test`], text: "body-secret-token" };
  }

  async listThread(messageId: string): Promise<MessageSummary[]> {
    this.threadCalls += 1;
    const found = this.messages.find((m) => m.id === messageId);
    if (!found?.conversationId) return [];
    return this.messages.filter((m) => m.conversationId === found.conversationId);
  }

  async organize(
    _messageId: string,
    _mailboxId: string | undefined,
    _action: OrganizeAction,
    _options?: OrganizeOptions,
  ): Promise<void> {}
}

function makeMessages(prefix: string, count: number, baseNow: number, stepMinutes = 60): MessageSummary[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-msg-${idx + 1}`,
    mailboxId: `${prefix}-SU5CT1g`,
    subject: `邮件主题 #${idx + 1} ${idx === 42 ? "发票归档" : "日常通知"}`,
    from: idx % 2 === 0 ? "alice@partner.test" : "bob@vendor.test",
    receivedAt: new Date(baseNow - idx * stepMinutes * 60_000).toISOString(),
    labels: ["INBOX", "UNREAD"],
    unread: true,
    starred: false,
  }));
}

describe("MailCache fast first-page & 30-day background sync", () => {
  it("fetches only fastFirstPageLimit on cold start, serves subsequent queries from SQLite, and backfills 30 days in background", async () => {
    const nowMs = Date.parse("2026-12-10T00:00:00.000Z");
    const mock = new MockRemoteProvider("imap", "user-imap-demo", makeMessages("user-imap-demo", 65, nowMs));
    const registry = new ProviderRegistry([], false, false, [mock]);
    const cache = await MailCache.open(":memory:", {
      windowDays: 30,
      fastFirstPageLimit: 20,
      backfillLimit: 200,
      freshTtlMs: 60_000,
      now: () => new Date(nowMs),
    });

    try {
      const first = await cache.search("user-1", registry, {
        query: "",
        mailboxId: mock.defaultMailboxId(),
      });
      assert.equal(mock.searchCalls[0]?.options?.limit, 20);
      assert.equal(first.messages.length, 20);
      assert.equal(first.syncStatus.fromCache, false);
      assert.equal(first.syncStatus.state, "syncing");
      assert.equal(first.syncStatus.windowDays, 30);

      await cache.waitForIdle();
      assert.equal(mock.searchCalls.length, 2);
      assert.equal(mock.searchCalls[1]?.options?.limit, 200);

      const cached = await cache.search("user-1", registry, {
        query: "发票归档",
        mailboxId: mock.defaultMailboxId(),
      });
      assert.equal(mock.searchCalls.length, 2);
      assert.equal(cached.syncStatus.fromCache, true);
      assert.equal(cached.syncStatus.state, "synced");
      assert.equal(cached.syncStatus.backfillCompleted, true);
      assert.equal(cached.messages.length, 1);
      assert.equal(cached.messages[0].id, "user-imap-demo-msg-43");
    } finally {
      cache.close();
    }
  });

  it("supports stale-while-revalidate and explicit refresh reconciliation", async () => {
    let clock = Date.parse("2026-12-10T00:00:00.000Z");
    const mock = new MockRemoteProvider("gmail", "user-gmail-1", makeMessages("user-gmail-1", 5, clock));
    const registry = new ProviderRegistry([], false, false, [mock]);
    const cache = await MailCache.open(":memory:", {
      windowDays: 30,
      fastFirstPageLimit: 20,
      freshTtlMs: 30_000,
      now: () => new Date(clock),
    });

    try {
      const first = await cache.search("user-1", registry, {
        query: "",
        mailboxId: mock.defaultMailboxId(),
      });
      assert.equal(first.messages.length, 5);
      assert.equal(first.syncStatus.state, "synced");
      assert.equal(mock.searchCalls.length, 1);

      mock.messages = [
        {
          id: "user-gmail-1-msg-new",
          mailboxId: mock.defaultMailboxId(),
          subject: "刚到的新邮件",
          from: "ceo@company.test",
          receivedAt: new Date(clock + 10_000).toISOString(),
          labels: ["INBOX", "UNREAD"],
          unread: true,
        },
        ...mock.messages.slice(1),
      ];

      const refreshed = await cache.search("user-1", registry, {
        query: "",
        mailboxId: mock.defaultMailboxId(),
        refresh: true,
      });
      assert.equal(mock.searchCalls.length, 2);
      assert.equal(refreshed.messages[0].id, "user-gmail-1-msg-new");
      assert.ok(!refreshed.messages.some((m) => m.id === "user-gmail-1-msg-1"));

      clock += 60_000;
      const staleHit = await cache.search("user-1", registry, {
        query: "",
        mailboxId: mock.defaultMailboxId(),
      });
      assert.equal(staleHit.syncStatus.fromCache, true);
      await cache.waitForIdle();
      assert.equal(mock.searchCalls.length, 3);
    } finally {
      cache.close();
    }
  });

  it("bypasses cache for body search and explicit >30d historical queries", async () => {
    const nowMs = Date.parse("2026-12-10T00:00:00.000Z");
    const oldMsg: MessageSummary = {
      id: "user-graph-1-msg-old",
      mailboxId: "user-graph-1-SU5CT1g",
      subject: "半年前的合同",
      from: "legal@partner.test",
      receivedAt: new Date(nowMs - 120 * 24 * 60 * 60_000).toISOString(),
      labels: ["INBOX"],
      unread: false,
    };
    const mock = new MockRemoteProvider("outlook", "user-graph-1", [
      ...makeMessages("user-graph-1", 3, nowMs),
      oldMsg,
    ]);
    const registry = new ProviderRegistry([], false, false, [mock]);
    const cache = await MailCache.open(":memory:", {
      windowDays: 30,
      now: () => new Date(nowMs),
    });

    try {
      await cache.search("user-1", registry, { query: "", mailboxId: mock.defaultMailboxId() });
      assert.equal(mock.searchCalls.length, 1);

      const bodyResult = await cache.search("user-1", registry, {
        query: "body-secret-token",
        mailboxId: mock.defaultMailboxId(),
        includeBody: true,
      });
      assert.equal(bodyResult.syncStatus.state, "live");
      assert.equal(bodyResult.syncStatus.fromCache, false);
      assert.equal(mock.searchCalls.length, 2);

      const oldResult = await cache.search("user-1", registry, {
        query: "合同",
        mailboxId: mock.defaultMailboxId(),
        since: new Date(nowMs - 180 * 24 * 60 * 60_000),
      });
      assert.equal(oldResult.syncStatus.state, "live");
      assert.equal(oldResult.messages.length, 1);
      assert.equal(oldResult.messages[0].id, "user-graph-1-msg-old");
    } finally {
      cache.close();
    }
  });

  it("deduplicates concurrent listMailboxes, updates cache on organize, and isolates invalidations", async () => {
    const nowMs = Date.parse("2026-12-10T00:00:00.000Z");
    const imap = new MockRemoteProvider("imap", "user-imap-a", makeMessages("user-imap-a", 4, nowMs));
    const gmail = new MockRemoteProvider("gmail", "user-gmail-b", makeMessages("user-gmail-b", 3, nowMs));
    imap.delayMs = 20;
    const registry = new ProviderRegistry([], false, false, [imap, gmail]);
    const cache = await MailCache.open(":memory:", { now: () => new Date(nowMs) });

    try {
      assert.equal(cache.resolveCachedMailboxId("user-1", registry, "user-imap-a"), null);
      const [boxes1, boxes2] = await Promise.all([
        cache.listMailboxes("user-1", registry),
        cache.listMailboxes("user-1", registry),
      ]);
      assert.equal(boxes1.length, 2);
      assert.equal(boxes2.length, 2);
      assert.equal(imap.listCalls, 1);
      assert.equal(gmail.listCalls, 1);
      assert.equal(cache.resolveCachedMailboxId("user-1", registry, imap.defaultMailboxId()), imap.defaultMailboxId());
      assert.equal(cache.resolveCachedMailboxId("user-1", registry, "user-imap-a"), imap.defaultMailboxId());
      assert.equal(imap.listCalls, 1);

      const across = await cache.search("user-1", registry, { query: "" });
      assert.equal(across.messages.length, 7);

      cache.applyOrganize("user-1", imap.defaultMailboxId(), "user-imap-a-msg-1", "mark_read");
      cache.applyOrganize("user-1", imap.defaultMailboxId(), "user-imap-a-msg-1", "star");
      cache.applyOrganize("user-1", imap.defaultMailboxId(), "user-imap-a-msg-2", "archive");
      const afterOrg = await cache.search("user-1", registry, {
        query: "",
        mailboxId: imap.defaultMailboxId(),
      });
      const firstMsg = afterOrg.messages.find((m) => m.id === "user-imap-a-msg-1");
      assert.equal(firstMsg?.unread, false);
      assert.equal(firstMsg?.starred, true);
      assert.ok(!afterOrg.messages.some((m) => m.id === "user-imap-a-msg-2"));

      cache.invalidateConnection("user-imap-a");
      assert.equal(cache.getSyncStatus("user-1", imap.defaultMailboxId()), null);
      assert.notEqual(cache.getSyncStatus("user-1", gmail.defaultMailboxId()), null);
    } finally {
      cache.close();
    }
  });

  it("integrates with HTTP /api/mail/search and /api/mail/messages/:id/organize", async () => {
    const nowMs = Date.parse("2026-12-10T00:00:00.000Z");
    const mock = new MockRemoteProvider("imap", "imap", makeMessages("imap", 35, nowMs));
    const registry = new ProviderRegistry([], false, false, [mock]);
    const cache = await MailCache.open(":memory:", {
      windowDays: 30,
      fastFirstPageLimit: 15,
      backfillLimit: 100,
      now: () => new Date(nowMs),
    });
    const server = await createApp({
      providers: registry,
      mailCache: cache,
      draftStore: null,
      webhookStore: null,
      auditSink: null,
      now: () => new Date(nowMs),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const res1 = await fetch(
        `${base}/api/mail/search?mailboxId=${encodeURIComponent(mock.defaultMailboxId())}&limit=10`,
        { headers: { authorization: "Bearer cache-test-read" } },
      );
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as {
        messages: MessageSummary[];
        syncStatus?: { state: string; fromCache: boolean; windowDays: number };
      };
      assert.equal(body1.messages.length, 10);
      assert.equal(body1.syncStatus?.windowDays, 30);
      assert.equal(body1.syncStatus?.fromCache, false);
      assert.equal(mock.searchCalls[0]?.options?.limit, 15);

      await cache.waitForIdle();

      const callsBefore = mock.searchCalls.length;
      const res2 = await fetch(
        `${base}/api/mail/search?mailboxId=${encodeURIComponent(mock.defaultMailboxId())}&limit=25`,
        { headers: { authorization: "Bearer cache-test-read" } },
      );
      const body2 = (await res2.json()) as {
        messages: MessageSummary[];
        nextCursor: string | null;
        syncStatus?: { state: string; fromCache: boolean; backfillCompleted: boolean };
      };
      assert.equal(mock.searchCalls.length, callsBefore);
      assert.equal(body2.messages.length, 25);
      assert.equal(body2.nextCursor, "25");
      assert.equal(body2.syncStatus?.fromCache, true);
      assert.equal(body2.syncStatus?.backfillCompleted, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cache.close();
    }
  });

  it("caches read bodies in memory only, syncs organize flags, and serves listThread from SQLite", async () => {
    let clock = Date.parse("2026-12-10T00:00:00.000Z");
    const msgs = makeMessages("user-imap-r", 4, clock).map((m, idx) => ({
      ...m,
      conversationId: idx < 2 ? "conv-shared" : `conv-${idx}`,
    }));
    const mock = new MockRemoteProvider("imap", "user-imap-r", msgs);
    mock.delayMs = 15;
    const registry = new ProviderRegistry([], false, false, [mock]);
    const cache = await MailCache.open(":memory:", {
      now: () => new Date(clock),
      readCacheTtlMs: 60_000,
    });

    try {
      await cache.search("user-1", registry, { query: "", mailboxId: mock.defaultMailboxId() });
      await cache.waitForIdle();

      const [r1, r2] = await Promise.all([
        cache.read("user-1", registry, msgs[0].id, mock.defaultMailboxId()),
        cache.read("user-1", registry, msgs[0].id, mock.defaultMailboxId()),
      ]);
      assert.equal(mock.readCalls, 1);
      assert.equal(r1?.text, "body-secret-token");
      assert.equal(r2?.text, "body-secret-token");

      cache.applyOrganize("user-1", mock.defaultMailboxId(), msgs[0].id, "star");
      cache.applyOrganize("user-1", mock.defaultMailboxId(), msgs[0].id, "mark_read");
      const r3 = await cache.read("user-1", registry, msgs[0].id, mock.defaultMailboxId());
      assert.equal(mock.readCalls, 1);
      assert.equal(r3?.starred, true);
      assert.equal(r3?.unread, false);

      const thread = await cache.listThread("user-1", registry, msgs[0].id, mock.defaultMailboxId());
      assert.equal(mock.threadCalls, 0);
      assert.equal(thread.length, 2);

      cache.applyOrganize("user-1", mock.defaultMailboxId(), msgs[0].id, "archive");
      await cache.read("user-1", registry, msgs[0].id, mock.defaultMailboxId());
      assert.equal(mock.readCalls, 2);

      cache.invalidateConnection("user-imap-r");
      await cache.read("user-1", registry, msgs[0].id, mock.defaultMailboxId());
      assert.equal(mock.readCalls, 3);

      clock += 61_000;
      await cache.read("user-1", registry, msgs[0].id, mock.defaultMailboxId());
      assert.equal(mock.readCalls, 4);
    } finally {
      cache.close();
    }
  });

  it("enforces registry authorization in listThread and read, isolates inFlightRead, and supports invalidateUserConnection", async () => {
    const nowMs = Date.parse("2026-12-10T00:00:00.000Z");
    const connA = new MockRemoteProvider("imap", "conn-a", [
      {
        id: "conn-a-msg-1",
        mailboxId: "conn-a-SU5CT1g",
        subject: "A thread 1",
        from: "a1@example.test",
        receivedAt: new Date(nowMs - 120_000).toISOString(),
        labels: ["INBOX"],
        unread: true,
        conversationId: "conv-a",
      },
      {
        id: "conn-a-msg-2",
        mailboxId: "conn-a-SU5CT1g",
        subject: "Re: A thread 1",
        from: "a2@example.test",
        receivedAt: new Date(nowMs - 60_000).toISOString(),
        labels: ["INBOX"],
        unread: false,
        conversationId: "conv-a",
      },
    ]);
    const connB = new MockRemoteProvider("outlook", "conn-b", [
      {
        id: "conn-b-msg-1",
        mailboxId: "conn-b-SU5CT1g",
        subject: "B secret thread 1",
        from: "b1@example.test",
        receivedAt: new Date(nowMs - 120_000).toISOString(),
        labels: ["INBOX"],
        unread: true,
        conversationId: "conv-b",
      },
      {
        id: "conn-b-msg-2",
        mailboxId: "conn-b-SU5CT1g",
        subject: "Re: B secret thread 1",
        from: "b2@example.test",
        receivedAt: new Date(nowMs - 60_000).toISOString(),
        labels: ["INBOX"],
        unread: false,
        conversationId: "conv-b",
      },
    ]);
    // Provider whose messageId does not start with connectionId or kind, forcing connectionId === "" when mailboxId is omitted
    const opaqueSecret: MessageSummary = {
      id: "opaque-b-msg-99",
      mailboxId: "conn-b-SU5CT1g",
      subject: "Opaque secret",
      from: "secret@example.test",
      receivedAt: new Date(nowMs - 30_000).toISOString(),
      labels: ["INBOX"],
      unread: true,
    };
    class OpaqueMockProvider extends MockRemoteProvider {
      override matchesMailbox(mailboxId: string): boolean {
        return mailboxId.startsWith("conn-b-") || mailboxId === "opaque-b-msg-99";
      }
    }
    const connBOpaque = new OpaqueMockProvider("outlook", "conn-b", [...connB.messages, opaqueSecret]);
    connBOpaque.delayMs = 20;

    const fullRegistry = new ProviderRegistry([], false, false, [connA, connBOpaque]);
    const restrictedRegistry = new ProviderRegistry([], false, false, [connA]);
    const cache = await MailCache.open(":memory:", { now: () => new Date(nowMs) });

    try {
      // Populate SQLite cache for user-1 and user-2 across both connections
      await cache.search("user-1", fullRegistry, { query: "" });
      await cache.search("user-2", fullRegistry, { query: "" });
      await cache.waitForIdle();

      // listThread must not leak conn-b cached rows to restrictedRegistry (both without and with mailboxId)
      const unauthThreadNoBox = await cache.listThread("user-1", restrictedRegistry, "conn-b-msg-1");
      assert.deepEqual(unauthThreadNoBox, []);
      await assert.rejects(
        () => cache.listThread("user-1", restrictedRegistry, "conn-b-msg-1", "conn-b-SU5CT1g"),
        /unknown mailbox/,
      );
      // Authorized connection still serves thread from SQLite
      const authThread = await cache.listThread("user-1", restrictedRegistry, "conn-a-msg-1");
      assert.equal(authThread.length, 2);
      assert.equal(connA.threadCalls, 0);

      // read without mailboxId caches conn-b message for fullRegistry, but must NOT serve to restrictedRegistry
      const readFull = await cache.read("user-1", fullRegistry, "conn-b-msg-1");
      assert.equal(readFull?.id, "conn-b-msg-1");
      const callsAfterFirstRead = connBOpaque.readCalls;
      const readFullCached = await cache.read("user-1", fullRegistry, "conn-b-msg-1");
      assert.equal(readFullCached?.id, "conn-b-msg-1");
      assert.equal(connBOpaque.readCalls, callsAfterFirstRead);

      const readRestricted = await cache.read("user-1", restrictedRegistry, "conn-b-msg-1");
      assert.equal(readRestricted, null);
      await assert.rejects(
        () => cache.read("user-1", restrictedRegistry, "conn-b-msg-1", "conn-b-SU5CT1g"),
        /unknown mailbox/,
      );
      // fullRegistry cache entry must remain intact after restrictedRegistry miss
      const readFullStillCached = await cache.read("user-1", fullRegistry, "conn-b-msg-1");
      assert.equal(readFullStillCached?.id, "conn-b-msg-1");
      assert.equal(connBOpaque.readCalls, callsAfterFirstRead);

      // Concurrent read without mailboxId across fullRegistry and restrictedRegistry must not share "" inFlightRead
      const opaqueRestricted = new ProviderRegistry([], false, false, [connA]);
      const [concurrentFull, concurrentRestricted] = await Promise.all([
        cache.read("user-1", fullRegistry, "opaque-b-msg-99"),
        cache.read("user-1", opaqueRestricted, "opaque-b-msg-99"),
      ]);
      assert.equal(concurrentFull?.id, "opaque-b-msg-99");
      assert.equal(concurrentRestricted, null);

      // Read conn-a and conn-b for user-1 and conn-b for user-2 before invalidateUserConnection
      await cache.read("user-1", fullRegistry, "conn-a-msg-1", "conn-a-SU5CT1g");
      await cache.read("user-2", fullRegistry, "conn-b-msg-1", "conn-b-SU5CT1g");

      cache.invalidateUserConnection("user-1", "conn-b");

      // user-1's conn-b cache (SQLite + readCache) is evicted
      assert.equal(cache.getSyncStatus("user-1", "conn-b-SU5CT1g"), null);
      assert.equal(cache.getCachedMessageSummary("user-1", "conn-b-msg-1"), null);
      const readsBeforeRevokedRefetch = connBOpaque.readCalls;
      await cache.read("user-1", fullRegistry, "conn-b-msg-1");
      assert.equal(connBOpaque.readCalls, readsBeforeRevokedRefetch + 1);

      // user-1's conn-a and user-2's conn-b remain intact
      assert.notEqual(cache.getSyncStatus("user-1", "conn-a-SU5CT1g"), null);
      assert.notEqual(cache.getSyncStatus("user-2", "conn-b-SU5CT1g"), null);
      const user2ReadsBeforeCachedCheck = connBOpaque.readCalls;
      const user2CachedRead = await cache.read("user-2", fullRegistry, "conn-b-msg-1", "conn-b-SU5CT1g");
      assert.equal(user2CachedRead?.id, "conn-b-msg-1");
      assert.equal(connBOpaque.readCalls, user2ReadsBeforeCachedCheck);
    } finally {
      cache.close();
    }
  });

  it("scopes searchAcrossProviders to each provider primary inbox without duplicating or leaking non-inbox folders", async () => {
    const nowMs = Date.parse("2026-12-10T00:00:00.000Z");
    const inboxId = "graph-conn-Zm9sZGVyQQ";
    const archiveId = "graph-conn-Zm9sZGVyQg";
    const sentId = "graph-conn-c2VudA";

    class OpaqueGraphLikeProvider implements Provider {
      readonly kind = "outlook" as const;
      readonly searchedMailboxes: Array<string | undefined> = [];

      cacheConnectionId(): string {
        return "graph-conn";
      }

      matchesMailbox(mailboxId: string): boolean {
        return mailboxId.startsWith("graph-conn-");
      }

      // Intentionally omits defaultMailboxId(), matching GraphProvider

      async listMailboxes(): Promise<Mailbox[]> {
        return [
          {
            id: inboxId,
            displayName: "Inbox",
            address: "owner@tenant.example",
            provider: "outlook",
            status: "connected",
            connectionId: "graph-conn",
            folderRole: "inbox",
          },
          {
            id: archiveId,
            displayName: "Archive",
            address: "owner@tenant.example",
            provider: "outlook",
            status: "connected",
            connectionId: "graph-conn",
            folderRole: "archive",
          },
          {
            id: sentId,
            displayName: "Sent Items",
            address: "owner@tenant.example",
            provider: "outlook",
            status: "connected",
            connectionId: "graph-conn",
            folderRole: "sent",
          },
        ];
      }

      async search(_query: string, mailboxId?: string): Promise<MessageSummary[]> {
        this.searchedMailboxes.push(mailboxId);
        if (mailboxId === archiveId) {
          return [
            {
              id: "graph-conn-msg-arch-1",
              mailboxId: archiveId,
              subject: "Old Archived Item",
              from: "archive@tenant.example",
              receivedAt: new Date(nowMs - 200_000).toISOString(),
              labels: ["Archive"],
              unread: false,
            },
          ];
        }
        if (mailboxId === sentId) {
          return [
            {
              id: "graph-conn-msg-sent-1",
              mailboxId: sentId,
              subject: "Sent Report",
              from: "owner@tenant.example",
              receivedAt: new Date(nowMs - 150_000).toISOString(),
              labels: ["Sent Items"],
              unread: false,
            },
          ];
        }
        return [
          {
            id: "graph-conn-msg-in-1",
            mailboxId: mailboxId ?? inboxId,
            subject: "Inbox Welcome",
            from: "sender@tenant.example",
            receivedAt: new Date(nowMs - 60_000).toISOString(),
            labels: ["Inbox"],
            unread: true,
          },
        ];
      }

      async read(): Promise<Message | null> {
        return null;
      }

      async organize(): Promise<void> {}
    }

    const graphLike = new OpaqueGraphLikeProvider();
    const registry = new ProviderRegistry([], false, false, [graphLike]);
    const cache = await MailCache.open(":memory:", { now: () => new Date(nowMs) });

    try {
      // Cache non-Inbox folders first
      const archiveRes = await cache.search("user-1", registry, { query: "", mailboxId: archiveId });
      assert.equal(archiveRes.messages.length, 1);
      const sentRes = await cache.search("user-1", registry, { query: "", mailboxId: sentId });
      assert.equal(sentRes.messages.length, 1);

      // Now search All Mail (no mailboxId) and Inbox explicitly
      const allMail1 = await cache.search("user-1", registry, { query: "" });
      const inboxOnly = await cache.search("user-1", registry, { query: "", mailboxId: inboxId });
      const allMail2 = await cache.search("user-1", registry, { query: "" });

      assert.deepEqual(
        allMail1.messages.map((m) => m.id),
        ["graph-conn-msg-in-1"],
      );
      assert.deepEqual(
        inboxOnly.messages.map((m) => m.id),
        ["graph-conn-msg-in-1"],
      );
      assert.deepEqual(
        allMail2.messages.map((m) => m.id),
        ["graph-conn-msg-in-1"],
      );
      assert.equal(allMail2.messages[0].mailboxId, inboxId);
      assert.ok(graphLike.searchedMailboxes.includes(inboxId));
      assert.equal(graphLike.searchedMailboxes.filter((id) => id === inboxId).length, 1);
    } finally {
      cache.close();
    }
  });
});
