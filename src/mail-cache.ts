import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "better-sqlite3";
import { hardenDbFilePermissions } from "./security.js";
import type {
  AttachmentInfo,
  Mailbox,
  MailboxSearchError,
  Message,
  MessageSummary,
  OrganizeAction,
  Provider,
  ProviderRegistry,
  SearchOptions,
} from "./providers.js";

export type SyncPhase = "none" | "fast_ready" | "syncing" | "synced" | "error";

export type SyncStatusView = {
  state: "live" | "syncing" | "synced" | "error";
  cachedCount: number;
  windowDays: number;
  lastSyncedAt: string | null;
  backfillCompleted: boolean;
  fromCache: boolean;
};

export type MailCacheOptions = {
  windowDays?: number;
  fastFirstPageLimit?: number;
  backfillLimit?: number;
  freshTtlMs?: number;
  mailboxListTtlMs?: number;
  readCacheTtlMs?: number;
  readCacheMaxEntries?: number;
  readCacheMaxBytes?: number;
  now?: () => Date;
  enableBackgroundSync?: boolean;
};

export type CachedSearchParams = {
  query: string;
  mailboxId?: string;
  sender?: string;
  since?: Date;
  before?: Date;
  includeBody?: boolean;
  refresh?: boolean;
};

export type CachedSearchResult = {
  messages: MessageSummary[];
  mailboxErrors: MailboxSearchError[];
  syncStatus: SyncStatusView;
};

type CachedMailboxRow = {
  mailbox_id: string;
  connection_id: string;
  display_name: string;
  address: string;
  provider: string;
  status: string;
  folder_role: string | null;
  cred_version: string;
  updated_at: number;
};

type CachedMessageRow = {
  message_id: string;
  mailbox_id: string;
  subject: string;
  sender: string;
  received_at: string;
  received_ms: number;
  labels_json: string;
  unread: number;
  starred: number;
  conversation_id: string | null;
  attachments_json: string | null;
};

type SyncStateRow = {
  owner_key: string;
  connection_id: string;
  mailbox_id: string;
  phase: string;
  window_days: number;
  cred_version: string;
  first_synced_at: number | null;
  last_synced_at: number | null;
  backfill_completed_at: number | null;
  synced_count: number;
  last_error: string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toReceivedMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isValidProviderKind(value: string): value is Mailbox["provider"] {
  return value === "imap" || value === "gmail" || value === "outlook";
}

function isValidFolderRole(value: string | null): value is NonNullable<Mailbox["folderRole"]> {
  return value === "inbox" || value === "sent" || value === "archive" || value === "junk" || value === "drafts" || value === "other";
}

export class MailCache {
  private readonly db: Database;
  private readonly windowDays: number;
  private readonly fastFirstPageLimit: number;
  private readonly backfillLimit: number;
  private readonly freshTtlMs: number;
  private readonly mailboxListTtlMs: number;
  private readonly readCacheTtlMs: number;
  private readonly readCacheMaxEntries: number;
  private readonly readCacheMaxBytes: number;
  private readonly now: () => Date;
  private readonly enableBackgroundSync: boolean;
  private closed = false;

  private readonly generations = new Map<string, number>();
  private readonly inFlightMailboxList = new Map<string, Promise<Mailbox[]>>();
  private readonly inFlightFastSync = new Map<string, Promise<void>>();
  private readonly inFlightBackfill = new Map<string, Promise<void>>();
  private readonly inFlightRefresh = new Map<string, Promise<void>>();
  private readonly inFlightRead = new Map<string, Promise<Message | null>>();
  private readonly readCache = new Map<
    string,
    { message: Message; ownerKey: string; connectionId: string; mailboxId: string; messageId: string; credVersion: string; cachedAt: number }
  >();

  private constructor(db: Database, options: MailCacheOptions = {}) {
    this.db = db;
    this.windowDays = Math.max(1, options.windowDays ?? 30);
    this.fastFirstPageLimit = Math.max(1, options.fastFirstPageLimit ?? 30);
    this.backfillLimit = Math.max(this.fastFirstPageLimit, options.backfillLimit ?? 500);
    this.freshTtlMs = Math.max(1_000, options.freshTtlMs ?? 45_000);
    this.mailboxListTtlMs = Math.max(1_000, options.mailboxListTtlMs ?? 300_000);
    this.readCacheTtlMs = Math.max(1_000, options.readCacheTtlMs ?? 300_000);
    this.readCacheMaxEntries = Math.max(1, options.readCacheMaxEntries ?? 64);
    this.readCacheMaxBytes = Math.max(4_096, options.readCacheMaxBytes ?? 512 * 1024);
    this.now = options.now ?? (() => new Date());
    this.enableBackgroundSync = options.enableBackgroundSync ?? true;
  }

  static async open(dbPath: string, options: MailCacheOptions = {}): Promise<MailCache> {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const imported = await import("better-sqlite3");
    const db = new imported.default(dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 5000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS cached_mailboxes (
        owner_key TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        mailbox_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        address TEXT NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        folder_role TEXT,
        cred_version TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner_key, mailbox_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cached_mailboxes_conn
        ON cached_mailboxes(owner_key, connection_id);

      CREATE TABLE IF NOT EXISTS cached_messages (
        owner_key TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        mailbox_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        sender TEXT NOT NULL,
        received_at TEXT NOT NULL,
        received_ms INTEGER NOT NULL,
        labels_json TEXT NOT NULL,
        unread INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0,
        conversation_id TEXT,
        attachments_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner_key, mailbox_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cached_messages_box_time
        ON cached_messages(owner_key, mailbox_id, received_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_cached_messages_conn_time
        ON cached_messages(owner_key, connection_id, received_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_cached_messages_conv
        ON cached_messages(owner_key, connection_id, conversation_id, received_ms ASC);

      CREATE TABLE IF NOT EXISTS sync_state (
        owner_key TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        mailbox_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        window_days INTEGER NOT NULL DEFAULT 30,
        cred_version TEXT NOT NULL DEFAULT '',
        first_synced_at INTEGER,
        last_synced_at INTEGER,
        backfill_completed_at INTEGER,
        synced_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        PRIMARY KEY (owner_key, mailbox_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sync_state_conn
        ON sync_state(owner_key, connection_id);
    `);
    const ensureColumn = (table: string, col: string, ddl: string) => {
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!cols.has(col)) db.exec(ddl);
    };
    ensureColumn("cached_mailboxes", "cred_version", "ALTER TABLE cached_mailboxes ADD COLUMN cred_version TEXT NOT NULL DEFAULT ''");
    ensureColumn("sync_state", "cred_version", "ALTER TABLE sync_state ADD COLUMN cred_version TEXT NOT NULL DEFAULT ''");
    hardenDbFilePermissions(dbPath);
    return new MailCache(db, options);
  }

  private connKey(ownerKey: string, connectionId: string): string {
    return `${ownerKey}::${connectionId}`;
  }

  private boxKey(ownerKey: string, mailboxId: string): string {
    return `${ownerKey}::${mailboxId}`;
  }

  private generationFor(connectionId: string): number {
    return this.generations.get(connectionId) ?? 0;
  }

  private windowSince(): Date {
    return new Date(this.now().getTime() - this.windowDays * DAY_MS);
  }

  private liveStatus(count: number): SyncStatusView {
    return {
      state: "live",
      cachedCount: count,
      windowDays: this.windowDays,
      lastSyncedAt: this.now().toISOString(),
      backfillCompleted: true,
      fromCache: false,
    };
  }

  resolveCachedMailboxId(
    ownerKey: string,
    registry: ProviderRegistry,
    mailboxId: string,
  ): string | null {
    if (this.closed) return null;
    const trimmed = mailboxId.trim();
    if (!trimmed) return null;
    const provider =
      registry.findProviderForMailbox(trimmed) ??
      registry.listProviders().find((candidate) => candidate.cacheConnectionId?.() === trimmed);
    const connectionId = provider?.cacheConnectionId?.();
    if (!provider || !connectionId) return null;
    const credVersion = provider.cacheVersion?.() ?? "";
    const cached = this.readCachedMailboxes(ownerKey, connectionId);
    if (
      cached.length === 0 ||
      cached[0].credVersion !== credVersion ||
      this.now().getTime() - cached[0].updatedAt >= this.mailboxListTtlMs
    ) {
      return null;
    }
    if (cached.some((entry) => entry.mailbox.id === trimmed)) return trimmed;
    if (trimmed === connectionId) {
      return (
        cached.find((entry) => entry.mailbox.folderRole === "inbox")?.mailbox.id ??
        cached[0].mailbox.id
      );
    }
    return null;
  }

  async listMailboxes(
    ownerKey: string,
    registry: ProviderRegistry,
    options?: { forceRefresh?: boolean },
  ): Promise<Mailbox[]> {
    const providers = registry.listProviders();
    if (this.closed || !providers.some((provider) => Boolean(provider.cacheConnectionId?.()))) {
      return registry.listMailboxes();
    }
    const results = await Promise.allSettled(
      providers.map((provider) => this.listProviderMailboxes(ownerKey, provider, options?.forceRefresh === true)),
    );
    const successful = results.flatMap((item) => (item.status === "fulfilled" ? [item.value] : []));
    if (successful.length === 0 && results.length > 0) {
      const failure = results.find((item) => item.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    }
    return successful.flat();
  }

  private async listProviderMailboxes(
    ownerKey: string,
    provider: Provider,
    forceRefresh: boolean,
  ): Promise<Mailbox[]> {
    const connectionId = provider.cacheConnectionId?.();
    if (!connectionId || this.closed) {
      return provider.listMailboxes();
    }
    const credVersion = provider.cacheVersion?.() ?? "";
    const nowMs = this.now().getTime();
    if (!forceRefresh) {
      const cached = this.readCachedMailboxes(ownerKey, connectionId);
      if (
        cached.length > 0 &&
        cached[0].credVersion === credVersion &&
        nowMs - cached[0].updatedAt < this.mailboxListTtlMs
      ) {
        return cached.map((entry) => entry.mailbox);
      }
    }
    const dedupeKey = this.connKey(ownerKey, connectionId);
    const existing = this.inFlightMailboxList.get(dedupeKey);
    if (existing) return existing;

    const gen = this.generationFor(connectionId);
    const task = (async () => {
      try {
        const boxes = await provider.listMailboxes();
        if (!this.closed && gen === this.generationFor(connectionId)) {
          this.saveCachedMailboxes(ownerKey, connectionId, boxes, credVersion);
        }
        return boxes;
      } catch (error) {
        if (!this.closed && !forceRefresh) {
          const fallback = this.readCachedMailboxes(ownerKey, connectionId);
          if (fallback.length > 0 && fallback[0].credVersion === credVersion) {
            return fallback.map((entry) => entry.mailbox);
          }
        }
        throw error;
      } finally {
        this.inFlightMailboxList.delete(dedupeKey);
      }
    })();
    this.inFlightMailboxList.set(dedupeKey, task);
    return task;
  }

  private readCachedMailboxes(
    ownerKey: string,
    connectionId: string,
  ): Array<{ mailbox: Mailbox; updatedAt: number; credVersion: string }> {
    const rows = this.db
      .prepare(
        `SELECT mailbox_id, connection_id, display_name, address, provider, status, folder_role, cred_version, updated_at
         FROM cached_mailboxes
         WHERE owner_key = ? AND connection_id = ?
         ORDER BY rowid ASC`,
      )
      .all(ownerKey, connectionId) as CachedMailboxRow[];
    return rows.map((row) => ({
      updatedAt: row.updated_at,
      credVersion: row.cred_version ?? "",
      mailbox: {
        id: row.mailbox_id,
        displayName: row.display_name,
        address: row.address,
        provider: isValidProviderKind(row.provider) ? row.provider : "imap",
        status: row.status === "connected" ? "connected" : "stub",
        connectionId: row.connection_id,
        ...(isValidFolderRole(row.folder_role) ? { folderRole: row.folder_role } : {}),
      },
    }));
  }

  private saveCachedMailboxes(ownerKey: string, connectionId: string, boxes: Mailbox[], credVersion: string): void {
    const nowMs = this.now().getTime();
    const tx = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM cached_mailboxes WHERE owner_key = ? AND connection_id = ?")
        .run(ownerKey, connectionId);
      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO cached_mailboxes
         (owner_key, connection_id, mailbox_id, display_name, address, provider, status, folder_role, cred_version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const box of boxes) {
        insert.run(
          ownerKey,
          connectionId,
          box.id,
          box.displayName,
          box.address,
          box.provider,
          box.status,
          box.folderRole ?? null,
          credVersion,
          nowMs,
        );
      }
    });
    tx();
  }

  async search(
    ownerKey: string,
    registry: ProviderRegistry,
    params: CachedSearchParams,
  ): Promise<CachedSearchResult> {
    const trimmedQuery = params.query.trim();
    const includeBody = params.includeBody === true && trimmedQuery.length > 0;
    const windowStart = this.windowSince();
    const asksBeforeWindow =
      params.since !== undefined && params.since.getTime() < windowStart.getTime() - 60_000;

    if (this.closed || includeBody || asksBeforeWindow) {
      const liveOptions: SearchOptions = {
        ...(params.since ? { since: params.since } : {}),
        ...(params.before ? { before: params.before } : {}),
        includeBody: params.includeBody === true,
      };
      if (params.mailboxId) {
        const messages = await registry.search(params.query, params.mailboxId, liveOptions);
        return {
          messages: this.filterMessages(messages, params),
          mailboxErrors: [],
          syncStatus: this.liveStatus(messages.length),
        };
      }
      const across = await registry.searchAcross(params.query, liveOptions);
      const filtered = this.filterMessages(across.messages, params);
      return {
        messages: filtered,
        mailboxErrors: across.mailboxErrors,
        syncStatus: this.liveStatus(filtered.length),
      };
    }

    if (params.mailboxId) {
      return this.searchSingleMailbox(ownerKey, registry, params.mailboxId, params);
    }
    return this.searchAcrossProviders(ownerKey, registry, params);
  }

  private async searchSingleMailbox(
    ownerKey: string,
    registry: ProviderRegistry,
    mailboxId: string,
    params: CachedSearchParams,
  ): Promise<CachedSearchResult> {
    const provider = registry.findProviderForMailbox(mailboxId);
    if (!provider) {
      throw new Error(`unknown mailbox: ${mailboxId}`);
    }
    const connectionId = provider.cacheConnectionId?.();
    if (!connectionId) {
      const messages = await provider.search(params.query, mailboxId, {
        ...(params.since ? { since: params.since } : {}),
        ...(params.before ? { before: params.before } : {}),
        includeBody: false,
      });
      return {
        messages: this.filterMessages(messages, params),
        mailboxErrors: [],
        syncStatus: this.liveStatus(messages.length),
      };
    }

    const credVersion = provider.cacheVersion?.() ?? "";
    let state = this.readSyncState(ownerKey, mailboxId);
    let fromCache = true;
    const nowMs = this.now().getTime();
    const versionMismatch = Boolean(state && (state.cred_version ?? "") !== credVersion);

    if (!state || versionMismatch || state.phase === "none" || state.phase === "error") {
      fromCache = false;
      await this.runFastFirstPageSync(ownerKey, connectionId, mailboxId, provider);
      state = this.readSyncState(ownerKey, mailboxId);
      if (state && !state.backfill_completed_at && this.enableBackgroundSync) {
        this.scheduleBackfill(ownerKey, connectionId, mailboxId, provider);
      }
    } else if (params.refresh) {
      fromCache = false;
      await this.runIncrementalRefresh(ownerKey, connectionId, mailboxId, provider);
      state = this.readSyncState(ownerKey, mailboxId);
      if (state && !state.backfill_completed_at && this.enableBackgroundSync) {
        this.scheduleBackfill(ownerKey, connectionId, mailboxId, provider);
      }
    } else {
      if (!state.backfill_completed_at && this.enableBackgroundSync) {
        this.scheduleBackfill(ownerKey, connectionId, mailboxId, provider);
      } else if (
        this.enableBackgroundSync &&
        (!state.last_synced_at || nowMs - state.last_synced_at >= this.freshTtlMs)
      ) {
        this.scheduleIncrementalRefresh(ownerKey, connectionId, mailboxId, provider);
      }
    }

    const messages = this.queryCachedMessages(ownerKey, {
      mailboxId,
      query: params.query,
      sender: params.sender,
      since: params.since,
      before: params.before,
    });
    const latestState = this.readSyncState(ownerKey, mailboxId);
    return {
      messages,
      mailboxErrors: [],
      syncStatus: this.presentSyncStatus(latestState, ownerKey, mailboxId, fromCache),
    };
  }

  private async searchAcrossProviders(
    ownerKey: string,
    registry: ProviderRegistry,
    params: CachedSearchParams,
  ): Promise<CachedSearchResult> {
    const providers = registry.listProviders();
    const mailboxErrors: MailboxSearchError[] = [];
    const collected: MessageSummary[] = [];
    let anySyncing = false;
    let allFromCache = true;
    let totalCached = 0;
    let newestSyncMs = 0;

    const settled = await Promise.allSettled(
      providers.map(async (provider) => {
        const connectionId = provider.cacheConnectionId?.();
        if (!connectionId) {
          allFromCache = false;
          const live = await provider.search(params.query, undefined, {
            ...(params.since ? { since: params.since } : {}),
            ...(params.before ? { before: params.before } : {}),
            includeBody: false,
          });
          return { messages: this.filterMessages(live, params), syncing: false, cachedCount: live.length, lastSyncMs: this.now().getTime() };
        }
        const primaryMailboxId = await this.resolvePrimaryMailboxId(ownerKey, connectionId, provider);
        const credVersion = provider.cacheVersion?.() ?? "";
        const existingStates = this.readConnectionSyncStates(ownerKey, connectionId);
        const primaryState = existingStates.find((s) => s.mailbox_id === primaryMailboxId);
        const nowMs = this.now().getTime();
        const versionMismatch = Boolean(primaryState && (primaryState.cred_version ?? "") !== credVersion);

        if (!primaryState || versionMismatch || primaryState.phase === "none" || primaryState.phase === "error") {
          allFromCache = false;
          await this.runFastFirstPageSync(ownerKey, connectionId, primaryMailboxId, provider);
          const after = this.readSyncState(ownerKey, primaryMailboxId);
          if (after && !after.backfill_completed_at && this.enableBackgroundSync) {
            this.scheduleBackfill(ownerKey, connectionId, primaryMailboxId, provider);
          }
        } else if (params.refresh) {
          allFromCache = false;
          await this.runIncrementalRefresh(ownerKey, connectionId, primaryMailboxId, provider);
        } else if (!primaryState.backfill_completed_at && this.enableBackgroundSync) {
          this.scheduleBackfill(ownerKey, connectionId, primaryMailboxId, provider);
        } else if (
          this.enableBackgroundSync &&
          (!primaryState.last_synced_at || nowMs - primaryState.last_synced_at >= this.freshTtlMs)
        ) {
          this.scheduleIncrementalRefresh(ownerKey, connectionId, primaryMailboxId, provider);
        }

        const rows = this.queryCachedMessages(ownerKey, {
          connectionId,
          mailboxId: primaryMailboxId,
          query: params.query,
          sender: params.sender,
          since: params.since,
          before: params.before,
        });
        const updatedState = this.readSyncState(ownerKey, primaryMailboxId);
        const isSyncing =
          this.inFlightBackfill.has(this.boxKey(ownerKey, primaryMailboxId)) ||
          updatedState?.phase === "syncing" ||
          updatedState?.phase === "fast_ready";
        return {
          messages: rows,
          syncing: isSyncing,
          cachedCount: updatedState?.synced_count ?? rows.length,
          lastSyncMs: updatedState?.last_synced_at ?? 0,
        };
      }),
    );

    settled.forEach((result, index) => {
      if (result.status === "fulfilled") {
        collected.push(...result.value.messages);
        if (result.value.syncing) anySyncing = true;
        totalCached += result.value.cachedCount;
        if (result.value.lastSyncMs > newestSyncMs) newestSyncMs = result.value.lastSyncMs;
      } else {
        mailboxErrors.push({
          mailboxId: `${providers[index].kind}-primary`,
          message: result.reason instanceof Error ? result.reason.message : "搜索失败",
        });
      }
    });

    const dedup = new Map<string, MessageSummary>();
    for (const msg of collected) {
      dedup.set(`${msg.mailboxId}::${msg.id}`, msg);
    }
    const merged = [...dedup.values()].sort(
      (a, b) => toReceivedMs(b.receivedAt) - toReceivedMs(a.receivedAt),
    );
    return {
      messages: merged,
      mailboxErrors,
      syncStatus: {
        state: anySyncing ? "syncing" : "synced",
        cachedCount: totalCached,
        windowDays: this.windowDays,
        lastSyncedAt: newestSyncMs ? new Date(newestSyncMs).toISOString() : null,
        backfillCompleted: !anySyncing,
        fromCache: allFromCache,
      },
    };
  }

  private async resolvePrimaryMailboxId(
    ownerKey: string,
    connectionId: string,
    provider: Provider,
  ): Promise<string> {
    const defaultId = provider.defaultMailboxId?.();
    if (defaultId) return defaultId;
    const credVersion = provider.cacheVersion?.() ?? "";
    const cached = this.readCachedMailboxes(ownerKey, connectionId);
    if (cached.length > 0 && cached[0].credVersion === credVersion) {
      const inbox = cached.find((entry) => entry.mailbox.folderRole === "inbox") ?? cached[0];
      if (inbox) return inbox.mailbox.id;
    }
    const boxes = await this.listProviderMailboxes(ownerKey, provider, false);
    const found = boxes.find((b) => b.folderRole === "inbox") ?? boxes[0];
    return found?.id ?? `${connectionId}-primary`;
  }

  private async runFastFirstPageSync(
    ownerKey: string,
    connectionId: string,
    mailboxId: string,
    provider: Provider,
  ): Promise<void> {
    const key = this.boxKey(ownerKey, mailboxId);
    const existing = this.inFlightFastSync.get(key);
    if (existing) return existing;

    const gen = this.generationFor(connectionId);
    const credVersion = provider.cacheVersion?.() ?? "";
    const task = (async () => {
      try {
        const since = this.windowSince();
        const messages = await provider.search("", mailboxId, {
          since,
          limit: this.fastFirstPageLimit,
        });
        if (this.closed || gen !== this.generationFor(connectionId)) return;
        const nowMs = this.now().getTime();
        const isComplete = messages.length < this.fastFirstPageLimit;
        this.upsertMessages(ownerKey, connectionId, mailboxId, messages, {
          pruneBeforeMs: since.getTime(),
          reconcileTopWindow: true,
        });
        const count = this.countCachedMessages(ownerKey, mailboxId);
        this.writeSyncState({
          owner_key: ownerKey,
          connection_id: connectionId,
          mailbox_id: mailboxId,
          phase: isComplete ? "synced" : "fast_ready",
          window_days: this.windowDays,
          cred_version: credVersion,
          first_synced_at: nowMs,
          last_synced_at: nowMs,
          backfill_completed_at: isComplete ? nowMs : null,
          synced_count: count,
          last_error: null,
        });
      } catch (error) {
        if (!this.closed && gen === this.generationFor(connectionId)) {
          const prev = this.readSyncState(ownerKey, mailboxId);
          this.writeSyncState({
            owner_key: ownerKey,
            connection_id: connectionId,
            mailbox_id: mailboxId,
            phase: prev?.first_synced_at && (prev.cred_version ?? "") === credVersion ? prev.phase : "error",
            window_days: this.windowDays,
            cred_version: credVersion,
            first_synced_at: prev?.first_synced_at ?? null,
            last_synced_at: prev?.last_synced_at ?? null,
            backfill_completed_at: prev?.backfill_completed_at ?? null,
            synced_count: prev?.synced_count ?? 0,
            last_error: error instanceof Error ? error.message : "同步失败",
          });
        }
        throw error;
      } finally {
        this.inFlightFastSync.delete(key);
      }
    })();

    this.inFlightFastSync.set(key, task);
    return task;
  }

  private scheduleBackfill(
    ownerKey: string,
    connectionId: string,
    mailboxId: string,
    provider: Provider,
  ): void {
    if (this.closed) return;
    const key = this.boxKey(ownerKey, mailboxId);
    if (this.inFlightBackfill.has(key)) return;

    const gen = this.generationFor(connectionId);
    const prev = this.readSyncState(ownerKey, mailboxId);
    if (prev && prev.phase !== "syncing") {
      this.writeSyncState({ ...prev, phase: "syncing", last_error: null });
    }

    const task = (async () => {
      try {
        const since = this.windowSince();
        const messages = await provider.search("", mailboxId, {
          since,
          limit: this.backfillLimit,
        });
        if (this.closed || gen !== this.generationFor(connectionId)) return;
        const nowMs = this.now().getTime();
        this.upsertMessages(ownerKey, connectionId, mailboxId, messages, {
          pruneBeforeMs: since.getTime(),
          replaceWindow: true,
        });
        const count = this.countCachedMessages(ownerKey, mailboxId);
        const current = this.readSyncState(ownerKey, mailboxId);
        this.writeSyncState({
          owner_key: ownerKey,
          connection_id: connectionId,
          mailbox_id: mailboxId,
          phase: "synced",
          window_days: this.windowDays,
          cred_version: provider.cacheVersion?.() ?? "",
          first_synced_at: current?.first_synced_at ?? nowMs,
          last_synced_at: nowMs,
          backfill_completed_at: nowMs,
          synced_count: count,
          last_error: null,
        });
      } catch (error) {
        if (!this.closed && gen === this.generationFor(connectionId)) {
          const current = this.readSyncState(ownerKey, mailboxId);
          if (current) {
            this.writeSyncState({
              ...current,
              phase: current.first_synced_at ? "fast_ready" : "error",
              last_error: error instanceof Error ? error.message : "后台同步失败",
            });
          }
        }
      } finally {
        this.inFlightBackfill.delete(key);
      }
    })();

    this.inFlightBackfill.set(key, task);
    void task.catch(() => undefined);
  }

  private async runIncrementalRefresh(
    ownerKey: string,
    connectionId: string,
    mailboxId: string,
    provider: Provider,
  ): Promise<void> {
    const key = this.boxKey(ownerKey, mailboxId);
    const existing = this.inFlightRefresh.get(key);
    if (existing) return existing;

    const gen = this.generationFor(connectionId);
    const task = (async () => {
      try {
        const since = this.windowSince();
        const messages = await provider.search("", mailboxId, {
          since,
          limit: this.fastFirstPageLimit,
        });
        if (this.closed || gen !== this.generationFor(connectionId)) return;
        const nowMs = this.now().getTime();
        const reachedEnd = messages.length < this.fastFirstPageLimit;
        this.upsertMessages(ownerKey, connectionId, mailboxId, messages, {
          pruneBeforeMs: since.getTime(),
          reconcileTopWindow: true,
          replaceWindow: reachedEnd,
        });
        const count = this.countCachedMessages(ownerKey, mailboxId);
        const prev = this.readSyncState(ownerKey, mailboxId);
        const backfillDoneAt = prev?.backfill_completed_at ?? (reachedEnd ? nowMs : null);
        this.writeSyncState({
          owner_key: ownerKey,
          connection_id: connectionId,
          mailbox_id: mailboxId,
          phase: backfillDoneAt ? "synced" : prev?.phase === "syncing" ? "syncing" : "fast_ready",
          window_days: this.windowDays,
          cred_version: provider.cacheVersion?.() ?? "",
          first_synced_at: prev?.first_synced_at ?? nowMs,
          last_synced_at: nowMs,
          backfill_completed_at: backfillDoneAt,
          synced_count: count,
          last_error: null,
        });
      } finally {
        this.inFlightRefresh.delete(key);
      }
    })();

    this.inFlightRefresh.set(key, task);
    return task;
  }

  private scheduleIncrementalRefresh(
    ownerKey: string,
    connectionId: string,
    mailboxId: string,
    provider: Provider,
  ): void {
    if (this.closed) return;
    void this.runIncrementalRefresh(ownerKey, connectionId, mailboxId, provider).catch(() => undefined);
  }

  warmConnection(ownerKey: string, connectionId: string, provider: Provider): void {
    if (this.closed || !this.enableBackgroundSync) return;
    const gen = this.generationFor(connectionId);
    void (async () => {
      try {
        const boxes = await this.listProviderMailboxes(ownerKey, provider, true);
        if (this.closed || gen !== this.generationFor(connectionId)) return;
        const inbox = boxes.find((b) => b.folderRole === "inbox") ?? boxes[0];
        if (!inbox) return;
        await this.runFastFirstPageSync(ownerKey, connectionId, inbox.id, provider);
        if (this.closed || gen !== this.generationFor(connectionId)) return;
        const state = this.readSyncState(ownerKey, inbox.id);
        if (state && !state.backfill_completed_at) {
          this.scheduleBackfill(ownerKey, connectionId, inbox.id, provider);
        }
      } catch {
      }
    })();
  }

  notifyNewMail(ownerKey: string, connectionId: string, provider: Provider): void {
    if (this.closed || !this.enableBackgroundSync) return;
    void (async () => {
      try {
        const primaryMailboxId = await this.resolvePrimaryMailboxId(ownerKey, connectionId, provider);
        const state = this.readSyncState(ownerKey, primaryMailboxId);
        if (!state || state.phase === "none") {
          await this.runFastFirstPageSync(ownerKey, connectionId, primaryMailboxId, provider);
          return;
        }
        await this.runIncrementalRefresh(ownerKey, connectionId, primaryMailboxId, provider);
      } catch {
      }
    })();
  }

  async read(
    ownerKey: string,
    registry: ProviderRegistry,
    messageId: string,
    mailboxId?: string,
  ): Promise<Message | null> {
    if (this.closed) return registry.read(messageId, mailboxId);
    const provider = mailboxId ? registry.findProviderForMailbox(mailboxId) : undefined;
    if (mailboxId && !provider) {
      return registry.read(messageId, mailboxId);
    }
    const connectionId = provider?.cacheConnectionId?.() ?? "";
    const credVersion = provider?.cacheVersion?.() ?? "";
    const key = `${ownerKey}::${connectionId}::${mailboxId ?? ""}::${messageId}`;
    const nowMs = this.now().getTime();

    const cached = this.readCache.get(key);
    if (cached) {
      const allowedProvider = registry.findProviderForMailbox(cached.mailboxId);
      if (!allowedProvider) {
        return registry.read(messageId, mailboxId);
      }
      const expectedCredVersion = provider ? credVersion : (allowedProvider.cacheVersion?.() ?? "");
      if (
        cached.credVersion === expectedCredVersion &&
        nowMs - cached.cachedAt < this.readCacheTtlMs
      ) {
        this.readCache.delete(key);
        this.readCache.set(key, cached);
        return { ...cached.message };
      }
      this.readCache.delete(key);
    }

    if (connectionId) {
      const existing = this.inFlightRead.get(key);
      if (existing) {
        const result = await existing;
        if (!result) return null;
        if (!registry.findProviderForMailbox(result.mailboxId)) {
          return registry.read(messageId, mailboxId);
        }
        return { ...result };
      }
    }

    const genSnapshot = new Map<string, number>();
    if (connectionId) {
      genSnapshot.set(connectionId, this.generationFor(connectionId));
    } else {
      for (const candidate of registry.listProviders()) {
        const cid = candidate.cacheConnectionId?.();
        if (cid) genSnapshot.set(cid, this.generationFor(cid));
      }
    }

    const task = (async () => {
      try {
        const fetched = await registry.read(messageId, mailboxId);
        if (fetched && !this.closed) {
          const fetchedProvider = provider ?? registry.findProviderForMailbox(fetched.mailboxId);
          const fetchedConnectionId = fetchedProvider?.cacheConnectionId?.() ?? "";
          const fetchedCredVersion = fetchedProvider?.cacheVersion?.() ?? "";
          const genUnchanged =
            !fetchedConnectionId ||
            (genSnapshot.get(fetchedConnectionId) ?? 0) === this.generationFor(fetchedConnectionId);
          if (genUnchanged) {
            const byteEstimate =
              Buffer.byteLength(fetched.text ?? "", "utf8") +
              Buffer.byteLength(fetched.rawHtml ?? "", "utf8");
            if (byteEstimate <= this.readCacheMaxBytes) {
              this.readCache.delete(key);
              this.readCache.set(key, {
                message: fetched,
                ownerKey,
                connectionId: fetchedConnectionId,
                mailboxId: fetched.mailboxId,
                messageId: fetched.id,
                credVersion: fetchedCredVersion,
                cachedAt: this.now().getTime(),
              });
              while (this.readCache.size > this.readCacheMaxEntries) {
                const oldest = this.readCache.keys().next().value;
                if (oldest === undefined) break;
                this.readCache.delete(oldest);
              }
            }
          }
        }
        return fetched;
      } finally {
        if (connectionId) this.inFlightRead.delete(key);
      }
    })();

    if (connectionId) {
      this.inFlightRead.set(key, task);
    }
    const result = await task;
    return result ? { ...result } : null;
  }

  async listThread(
    ownerKey: string,
    registry: ProviderRegistry,
    messageId: string,
    mailboxId?: string,
  ): Promise<MessageSummary[]> {
    const mailboxProvider = mailboxId ? registry.findProviderForMailbox(mailboxId) : undefined;
    if (!this.closed && (!mailboxId || mailboxProvider)) {
      const allowedConnectionIds = new Set(
        registry
          .listProviders()
          .map((provider) => provider.cacheConnectionId?.())
          .filter((id): id is string => Boolean(id)),
      );
      const mailboxConnectionId = mailboxProvider?.cacheConnectionId?.();
      const target = mailboxId
        ? (this.db
            .prepare(
              "SELECT connection_id, conversation_id FROM cached_messages WHERE owner_key = ? AND mailbox_id = ? AND message_id = ? LIMIT 1",
            )
            .get(ownerKey, mailboxId, messageId) as
            | { connection_id: string; conversation_id: string | null }
            | undefined)
        : (
            this.db
              .prepare(
                "SELECT connection_id, conversation_id FROM cached_messages WHERE owner_key = ? AND message_id = ?",
              )
              .all(ownerKey, messageId) as Array<{
              connection_id: string;
              conversation_id: string | null;
            }>
          ).find((row) => allowedConnectionIds.has(row.connection_id));

      if (
        target?.conversation_id &&
        allowedConnectionIds.has(target.connection_id) &&
        (!mailboxConnectionId || target.connection_id === mailboxConnectionId)
      ) {
        const rows = (
          this.db
            .prepare(
              `SELECT connection_id, message_id, mailbox_id, subject, sender, received_at, received_ms, labels_json, unread, starred, conversation_id, attachments_json
               FROM cached_messages
               WHERE owner_key = ? AND connection_id = ? AND conversation_id = ?
               ORDER BY received_ms ASC`,
            )
            .all(ownerKey, target.connection_id, target.conversation_id) as Array<
            CachedMessageRow & { connection_id: string }
          >
        ).filter((row) => allowedConnectionIds.has(row.connection_id));
        if (rows.length > 0) {
          const seen = new Set<string>();
          return rows
            .filter((row) => (seen.has(row.message_id) ? false : (seen.add(row.message_id), true)))
            .map((row) => {
              const attachments = parseJson<AttachmentInfo[] | undefined>(row.attachments_json, undefined);
              return {
                id: row.message_id,
                mailboxId: row.mailbox_id,
                subject: row.subject,
                from: row.sender,
                receivedAt: row.received_at,
                labels: parseJson<string[]>(row.labels_json, []),
                unread: row.unread === 1,
                starred: row.starred === 1,
                ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
                ...(attachments && attachments.length > 0 ? { attachments } : {}),
              };
            });
        }
      }
    }
    return registry.listThread(messageId, mailboxId);
  }

  applyOrganize(
    ownerKey: string,
    mailboxId: string,
    messageId: string,
    action: OrganizeAction,
    destinationMailboxId?: string,
  ): void {
    if (this.closed) return;
    for (const [key, entry] of this.readCache) {
      if (entry.ownerKey !== ownerKey || entry.messageId !== messageId) continue;
      if (action === "mark_read") {
        entry.message = { ...entry.message, unread: false };
      } else if (action === "star" || action === "unstar") {
        entry.message = { ...entry.message, starred: action === "star" };
      } else if (action === "junk" || action === "archive" || action === "move") {
        this.readCache.delete(key);
      }
    }
    if (action === "mark_read") {
      const row = this.db
        .prepare("SELECT labels_json FROM cached_messages WHERE owner_key = ? AND mailbox_id = ? AND message_id = ?")
        .get(ownerKey, mailboxId, messageId) as { labels_json: string } | undefined;
      if (!row) return;
      const labels = new Set(parseJson<string[]>(row.labels_json, []));
      labels.delete("UNREAD");
      this.db
        .prepare(
          "UPDATE cached_messages SET unread = 0, labels_json = ?, updated_at = ? WHERE owner_key = ? AND mailbox_id = ? AND message_id = ?",
        )
        .run(JSON.stringify([...labels]), this.now().getTime(), ownerKey, mailboxId, messageId);
      return;
    }
    if (action === "star" || action === "unstar") {
      const starred = action === "star" ? 1 : 0;
      this.db
        .prepare(
          "UPDATE cached_messages SET starred = ?, updated_at = ? WHERE owner_key = ? AND mailbox_id = ? AND message_id = ?",
        )
        .run(starred, this.now().getTime(), ownerKey, mailboxId, messageId);
      return;
    }
    if (action === "junk" || action === "archive" || action === "move") {
      const tx = this.db.transaction(() => {
        this.db
          .prepare("DELETE FROM cached_messages WHERE owner_key = ? AND mailbox_id = ? AND message_id = ?")
          .run(ownerKey, mailboxId, messageId);
        const count = this.countCachedMessages(ownerKey, mailboxId);
        this.db
          .prepare("UPDATE sync_state SET synced_count = ? WHERE owner_key = ? AND mailbox_id = ?")
          .run(count, ownerKey, mailboxId);
        if (destinationMailboxId) {
          this.db
            .prepare("UPDATE sync_state SET last_synced_at = 0 WHERE owner_key = ? AND mailbox_id = ?")
            .run(ownerKey, destinationMailboxId);
        }
      });
      tx();
    }
  }

  invalidateConnection(connectionId: string): void {
    this.generations.set(connectionId, this.generationFor(connectionId) + 1);
    for (const [key, entry] of this.readCache) {
      if (
        entry.connectionId === connectionId ||
        (entry.connectionId === "" &&
          (entry.mailboxId === connectionId || entry.mailboxId.startsWith(`${connectionId}-`)))
      ) {
        this.readCache.delete(key);
      }
    }
    if (this.closed) return;
    const tx = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM cached_mailboxes WHERE connection_id = ?")
        .run(connectionId);
      this.db
        .prepare("DELETE FROM cached_messages WHERE connection_id = ?")
        .run(connectionId);
      this.db
        .prepare("DELETE FROM sync_state WHERE connection_id = ?")
        .run(connectionId);
    });
    tx();
  }

  invalidateUserConnection(ownerKey: string, connectionId: string): void {
    this.generations.set(connectionId, this.generationFor(connectionId) + 1);
    for (const [key, entry] of this.readCache) {
      if (entry.ownerKey !== ownerKey) continue;
      if (
        entry.connectionId === connectionId ||
        entry.connectionId === "" ||
        entry.mailboxId === connectionId ||
        entry.mailboxId.startsWith(`${connectionId}-`)
      ) {
        this.readCache.delete(key);
      }
    }
    if (this.closed) return;
    const tx = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM cached_mailboxes WHERE owner_key = ? AND connection_id = ?")
        .run(ownerKey, connectionId);
      this.db
        .prepare("DELETE FROM cached_messages WHERE owner_key = ? AND connection_id = ?")
        .run(ownerKey, connectionId);
      this.db
        .prepare("DELETE FROM sync_state WHERE owner_key = ? AND connection_id = ?")
        .run(ownerKey, connectionId);
    });
    tx();
  }

  getCachedMessageSummary(ownerKey: string, messageId: string, mailboxId?: string): MessageSummary | null {
    if (this.closed || !messageId) return null;
    const row = (
      mailboxId
        ? this.db
            .prepare(
              `SELECT message_id, mailbox_id, subject, sender, received_at, received_ms, labels_json, unread, starred, conversation_id, attachments_json
               FROM cached_messages
               WHERE owner_key = ? AND message_id = ? AND mailbox_id = ?
               LIMIT 1`,
            )
            .get(ownerKey, messageId, mailboxId)
        : this.db
            .prepare(
              `SELECT message_id, mailbox_id, subject, sender, received_at, received_ms, labels_json, unread, starred, conversation_id, attachments_json
               FROM cached_messages
               WHERE owner_key = ? AND message_id = ?
               ORDER BY received_ms DESC
               LIMIT 1`,
            )
            .get(ownerKey, messageId)
    ) as CachedMessageRow | undefined;
    if (!row) return null;
    return {
      id: row.message_id,
      mailboxId: row.mailbox_id,
      subject: row.subject,
      from: row.sender,
      receivedAt: row.received_at,
      labels: parseJson<string[]>(row.labels_json, []),
      unread: row.unread === 1,
      starred: row.starred === 1,
      ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
      ...(row.attachments_json
        ? { attachments: parseJson<AttachmentInfo[]>(row.attachments_json, []) }
        : {}),
    };
  }

  getSyncStatus(ownerKey: string, mailboxId: string): SyncStatusView | null {
    if (this.closed) return null;
    const state = this.readSyncState(ownerKey, mailboxId);
    if (!state) return null;
    return this.presentSyncStatus(state, ownerKey, mailboxId, true);
  }

  private upsertMessages(
    ownerKey: string,
    connectionId: string,
    mailboxId: string,
    messages: MessageSummary[],
    options: { pruneBeforeMs?: number; reconcileTopWindow?: boolean; replaceWindow?: boolean },
  ): void {
    const nowMs = this.now().getTime();
    const tx = this.db.transaction(() => {
      if (options.replaceWindow) {
        this.db
          .prepare("DELETE FROM cached_messages WHERE owner_key = ? AND mailbox_id = ?")
          .run(ownerKey, mailboxId);
      } else {
        if (options.pruneBeforeMs !== undefined) {
          this.db
            .prepare("DELETE FROM cached_messages WHERE owner_key = ? AND mailbox_id = ? AND received_ms < ?")
            .run(ownerKey, mailboxId, options.pruneBeforeMs);
        }
        if (options.reconcileTopWindow && messages.length > 0) {
          const oldestFetchedMs = Math.min(...messages.map((m) => toReceivedMs(m.receivedAt)));
          const fetchedIds = new Set(messages.map((m) => m.id));
          const existingTop = this.db
            .prepare(
              "SELECT message_id FROM cached_messages WHERE owner_key = ? AND mailbox_id = ? AND received_ms >= ?",
            )
            .all(ownerKey, mailboxId, oldestFetchedMs) as Array<{ message_id: string }>;
          const del = this.db.prepare(
            "DELETE FROM cached_messages WHERE owner_key = ? AND mailbox_id = ? AND message_id = ?",
          );
          for (const row of existingTop) {
            if (!fetchedIds.has(row.message_id)) {
              del.run(ownerKey, mailboxId, row.message_id);
            }
          }
        }
      }

      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO cached_messages
         (owner_key, connection_id, mailbox_id, message_id, subject, sender, received_at, received_ms, labels_json, unread, starred, conversation_id, attachments_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const msg of messages) {
        stmt.run(
          ownerKey,
          connectionId,
          mailboxId,
          msg.id,
          msg.subject,
          msg.from,
          msg.receivedAt,
          toReceivedMs(msg.receivedAt),
          JSON.stringify(msg.labels ?? []),
          msg.unread ? 1 : 0,
          msg.starred ? 1 : 0,
          msg.conversationId ?? null,
          msg.attachments ? JSON.stringify(msg.attachments) : null,
          nowMs,
        );
      }
    });
    tx();
  }

  private queryCachedMessages(
    ownerKey: string,
    filter: {
      mailboxId?: string;
      connectionId?: string;
      query: string;
      sender?: string;
      since?: Date;
      before?: Date;
    },
  ): MessageSummary[] {
    const clauses = ["owner_key = ?"];
    const args: unknown[] = [ownerKey];
    if (filter.mailboxId) {
      clauses.push("mailbox_id = ?");
      args.push(filter.mailboxId);
    }
    if (filter.connectionId) {
      clauses.push("connection_id = ?");
      args.push(filter.connectionId);
    }
    if (filter.since) {
      clauses.push("received_ms >= ?");
      args.push(filter.since.getTime());
    }
    if (filter.before) {
      clauses.push("received_ms < ?");
      args.push(filter.before.getTime());
    }
    const senderTerm = (filter.sender ?? "").trim().toLowerCase();
    if (senderTerm) {
      clauses.push("LOWER(sender) LIKE ?");
      args.push(`%${senderTerm}%`);
    }
    const terms = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
    for (const term of terms) {
      clauses.push("(LOWER(subject) LIKE ? OR LOWER(sender) LIKE ?)");
      const pattern = `%${term}%`;
      args.push(pattern, pattern);
    }

    const rows = this.db
      .prepare(
        `SELECT message_id, mailbox_id, subject, sender, received_at, received_ms, labels_json, unread, starred, conversation_id, attachments_json
         FROM cached_messages
         WHERE ${clauses.join(" AND ")}
         ORDER BY received_ms DESC, rowid ASC`,
      )
      .all(...args) as CachedMessageRow[];

    return rows.map((row) => ({
      id: row.message_id,
      mailboxId: row.mailbox_id,
      subject: row.subject,
      from: row.sender,
      receivedAt: row.received_at,
      labels: parseJson<string[]>(row.labels_json, []),
      unread: row.unread === 1,
      starred: row.starred === 1,
      ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
      ...(row.attachments_json
        ? { attachments: parseJson<AttachmentInfo[]>(row.attachments_json, []) }
        : {}),
    }));
  }

  private filterMessages(messages: MessageSummary[], params: CachedSearchParams): MessageSummary[] {
    const sender = (params.sender ?? "").trim().toLowerCase();
    const sinceMs = params.since?.getTime();
    const beforeMs = params.before?.getTime();
    return messages.filter((msg) => {
      const at = toReceivedMs(msg.receivedAt);
      if (sender && !msg.from.toLowerCase().includes(sender)) return false;
      if (sinceMs !== undefined && at < sinceMs) return false;
      if (beforeMs !== undefined && at >= beforeMs) return false;
      return true;
    });
  }

  private countCachedMessages(ownerKey: string, mailboxId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM cached_messages WHERE owner_key = ? AND mailbox_id = ?")
      .get(ownerKey, mailboxId) as { count: number };
    return row.count;
  }

  private readSyncState(ownerKey: string, mailboxId: string): SyncStateRow | null {
    const row = this.db
      .prepare("SELECT * FROM sync_state WHERE owner_key = ? AND mailbox_id = ?")
      .get(ownerKey, mailboxId) as SyncStateRow | undefined;
    return row ?? null;
  }

  private readConnectionSyncStates(ownerKey: string, connectionId: string): SyncStateRow[] {
    return this.db
      .prepare("SELECT * FROM sync_state WHERE owner_key = ? AND connection_id = ?")
      .all(ownerKey, connectionId) as SyncStateRow[];
  }

  private writeSyncState(state: SyncStateRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO sync_state
         (owner_key, connection_id, mailbox_id, phase, window_days, cred_version, first_synced_at, last_synced_at, backfill_completed_at, synced_count, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        state.owner_key,
        state.connection_id,
        state.mailbox_id,
        state.phase,
        state.window_days,
        state.cred_version ?? "",
        state.first_synced_at,
        state.last_synced_at,
        state.backfill_completed_at,
        state.synced_count,
        state.last_error,
      );
  }

  private presentSyncStatus(
    state: SyncStateRow | null,
    ownerKey: string,
    mailboxId: string,
    fromCache: boolean,
  ): SyncStatusView {
    const key = this.boxKey(ownerKey, mailboxId);
    const activelySyncing =
      this.inFlightBackfill.has(key) ||
      this.inFlightFastSync.has(key) ||
      state?.phase === "syncing" ||
      state?.phase === "fast_ready";
    return {
      state: state?.phase === "error" ? "error" : activelySyncing ? "syncing" : "synced",
      cachedCount: state?.synced_count ?? 0,
      windowDays: state?.window_days ?? this.windowDays,
      lastSyncedAt: state?.last_synced_at ? new Date(state.last_synced_at).toISOString() : null,
      backfillCompleted: Boolean(state?.backfill_completed_at),
      fromCache,
    };
  }

  async waitForIdle(): Promise<void> {
    while (
      this.inFlightMailboxList.size > 0 ||
      this.inFlightFastSync.size > 0 ||
      this.inFlightBackfill.size > 0 ||
      this.inFlightRefresh.size > 0
    ) {
      await Promise.allSettled([
        ...this.inFlightMailboxList.values(),
        ...this.inFlightFastSync.values(),
        ...this.inFlightBackfill.values(),
        ...this.inFlightRefresh.values(),
      ]);
    }
  }

  close(): void {
    this.closed = true;
    this.readCache.clear();
    this.db.close();
  }
}
