import * as SQLite from "expo-sqlite";
import type {
  FolderRole,
  InstanceId,
  MemberRole,
  SessionId,
} from "@contract/index";
import { PUSH_PREF_KEYS, scopedPushPrefKey } from "@/push/push-utils";

export interface ServerInstanceRecord {
  id: InstanceId;
  label: string;
  baseUrl: string;
  publicBase: string;
  serverVersion: string;
  userEmail: string;
  role: MemberRole;
  sessionId: SessionId;
  tokenExpiresAt: number;
  allowInsecureLan: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CachedMailboxRow {
  instanceId: InstanceId;
  mailboxId: string;
  displayName: string;
  address: string;
  provider: string;
  status: string;
  enabled: boolean;
  connectionId: string | null;
  folderRole: FolderRole | null;
  updatedAt: number;
}

export interface CachedMessageHeaderRow {
  instanceId: InstanceId;
  messageId: string;
  mailboxId: string;
  subject: string;
  from: string;
  receivedAt: string;
  unread: boolean;
  starred: boolean;
  hasAttachments: boolean;
  conversationId: string | null;
  updatedAt: number;
}

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

async function initDatabase(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync("nx_inbox_mobile.db");
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS instances (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      base_url TEXT NOT NULL,
      public_base TEXT NOT NULL,
      server_version TEXT NOT NULL,
      user_email TEXT NOT NULL,
      role TEXT NOT NULL,
      session_id TEXT NOT NULL,
      token_expires_at INTEGER NOT NULL,
      allow_insecure_lan INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mailboxes_cache (
      instance_id TEXT NOT NULL,
      mailbox_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      address TEXT NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      connection_id TEXT,
      folder_role TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (instance_id, mailbox_id),
      FOREIGN KEY (instance_id) REFERENCES instances(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS message_headers_cache (
      instance_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      mailbox_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      sender TEXT NOT NULL,
      received_at TEXT NOT NULL,
      unread INTEGER NOT NULL,
      starred INTEGER NOT NULL,
      has_attachments INTEGER NOT NULL,
      conversation_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (instance_id, message_id),
      FOREIGN KEY (instance_id) REFERENCES instances(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_headers_instance_received
      ON message_headers_cache (instance_id, received_at DESC);
  `);
  return db;
}

export function getDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = initDatabase();
  }
  return dbPromise;
}

type RawInstanceRow = {
  id: string;
  label: string;
  base_url: string;
  public_base: string;
  server_version: string;
  user_email: string;
  role: string;
  session_id: string;
  token_expires_at: number;
  allow_insecure_lan: number;
  created_at: string;
  updated_at: string;
};

function mapInstanceRow(row: RawInstanceRow): ServerInstanceRecord {
  const role: MemberRole =
    row.role === "admin" || row.role === "approver" ? row.role : "member";
  return {
    id: row.id as InstanceId,
    label: row.label,
    baseUrl: row.base_url,
    publicBase: row.public_base,
    serverVersion: row.server_version,
    userEmail: row.user_email,
    role,
    sessionId: row.session_id as SessionId,
    tokenExpiresAt: row.token_expires_at,
    allowInsecureLan: row.allow_insecure_lan === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listInstances(): Promise<ServerInstanceRecord[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<RawInstanceRow>(
    "SELECT * FROM instances ORDER BY updated_at DESC",
  );
  return rows.map(mapInstanceRow);
}

export async function getInstance(id: InstanceId): Promise<ServerInstanceRecord | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<RawInstanceRow>(
    "SELECT * FROM instances WHERE id = ?",
    [id],
  );
  return row ? mapInstanceRow(row) : null;
}

export async function upsertInstance(instance: ServerInstanceRecord): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    `INSERT INTO instances (
       id, label, base_url, public_base, server_version, user_email, role,
       session_id, token_expires_at, allow_insecure_lan, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       label = excluded.label,
       base_url = excluded.base_url,
       public_base = excluded.public_base,
       server_version = excluded.server_version,
       user_email = excluded.user_email,
       role = excluded.role,
       session_id = excluded.session_id,
       token_expires_at = excluded.token_expires_at,
       allow_insecure_lan = excluded.allow_insecure_lan,
       updated_at = excluded.updated_at`,
    [
      instance.id,
      instance.label,
      instance.baseUrl,
      instance.publicBase,
      instance.serverVersion,
      instance.userEmail,
      instance.role,
      instance.sessionId,
      instance.tokenExpiresAt,
      instance.allowInsecureLan ? 1 : 0,
      instance.createdAt,
      instance.updatedAt,
    ],
  );
}

export async function updateInstanceSessionMeta(
  id: InstanceId,
  sessionId: SessionId,
  tokenExpiresAt: number,
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "UPDATE instances SET session_id = ?, token_expires_at = ?, updated_at = ? WHERE id = ?",
    [sessionId, tokenExpiresAt, new Date().toISOString(), id],
  );
}

export async function deleteInstanceCascade(id: InstanceId): Promise<void> {
  const db = await getDatabase();
  const prefKeys = PUSH_PREF_KEYS.map((key) => scopedPushPrefKey(key, id));
  const placeholders = prefKeys.map(() => "?").join(", ");
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM message_headers_cache WHERE instance_id = ?", [id]);
    await db.runAsync("DELETE FROM mailboxes_cache WHERE instance_id = ?", [id]);
    await db.runAsync("DELETE FROM instances WHERE id = ?", [id]);
    await db.runAsync(`DELETE FROM preferences WHERE key IN (${placeholders})`, prefKeys);
  });
}

export async function getAllPreferences(): Promise<Record<string, string>> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{ key: string; value: string }>(
    "SELECT key, value FROM preferences",
  );
  const out: Record<string, string> = {};
  for (const row of rows) {
    out[row.key] = row.value;
  }
  return out;
}

export async function setPreference(key: string, value: string | null): Promise<void> {
  const db = await getDatabase();
  if (value === null) {
    await db.runAsync("DELETE FROM preferences WHERE key = ?", [key]);
    return;
  }
  await db.runAsync(
    "INSERT INTO preferences (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value],
  );
}

export async function replaceMailboxesCache(
  instanceId: InstanceId,
  mailboxes: Omit<CachedMailboxRow, "instanceId" | "updatedAt">[],
): Promise<void> {
  const db = await getDatabase();
  const now = Date.now();
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM mailboxes_cache WHERE instance_id = ?", [instanceId]);
    for (const box of mailboxes) {
      await db.runAsync(
        `INSERT INTO mailboxes_cache (
           instance_id, mailbox_id, display_name, address, provider, status,
           enabled, connection_id, folder_role, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          instanceId,
          box.mailboxId,
          box.displayName,
          box.address,
          box.provider,
          box.status,
          box.enabled ? 1 : 0,
          box.connectionId,
          box.folderRole,
          now,
        ],
      );
    }
  });
}

export async function listCachedMailboxes(instanceId: InstanceId): Promise<CachedMailboxRow[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    instance_id: string;
    mailbox_id: string;
    display_name: string;
    address: string;
    provider: string;
    status: string;
    enabled: number;
    connection_id: string | null;
    folder_role: string | null;
    updated_at: number;
  }>("SELECT * FROM mailboxes_cache WHERE instance_id = ?", [instanceId]);
  return rows.map((r) => ({
    instanceId: r.instance_id as InstanceId,
    mailboxId: r.mailbox_id,
    displayName: r.display_name,
    address: r.address,
    provider: r.provider,
    status: r.status,
    enabled: r.enabled === 1,
    connectionId: r.connection_id,
    folderRole: (r.folder_role as FolderRole | null) ?? null,
    updatedAt: r.updated_at,
  }));
}

export async function upsertMessageHeadersCache(
  instanceId: InstanceId,
  headers: Omit<CachedMessageHeaderRow, "instanceId" | "updatedAt">[],
): Promise<void> {
  if (headers.length === 0) return;
  const db = await getDatabase();
  const now = Date.now();
  await db.withTransactionAsync(async () => {
    for (const item of headers) {
      await db.runAsync(
        `INSERT INTO message_headers_cache (
           instance_id, message_id, mailbox_id, subject, sender, received_at,
           unread, starred, has_attachments, conversation_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id, message_id) DO UPDATE SET
           mailbox_id = excluded.mailbox_id,
           subject = excluded.subject,
           sender = excluded.sender,
           received_at = excluded.received_at,
           unread = excluded.unread,
           starred = excluded.starred,
           has_attachments = excluded.has_attachments,
           conversation_id = excluded.conversation_id,
           updated_at = excluded.updated_at`,
        [
          instanceId,
          item.messageId,
          item.mailboxId,
          item.subject,
          item.from,
          item.receivedAt,
          item.unread ? 1 : 0,
          item.starred ? 1 : 0,
          item.hasAttachments ? 1 : 0,
          item.conversationId,
          now,
        ],
      );
    }
    // Keep cache bounded to recent 300 message headers per instance.
    await db.runAsync(
      `DELETE FROM message_headers_cache
       WHERE instance_id = ?
         AND message_id NOT IN (
           SELECT message_id FROM message_headers_cache
           WHERE instance_id = ?
           ORDER BY received_at DESC
           LIMIT 300
         )`,
      [instanceId, instanceId],
    );
  });
}

export async function deleteCachedMessageHeader(
  instanceId: InstanceId,
  messageId: string,
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "DELETE FROM message_headers_cache WHERE instance_id = ? AND message_id = ?",
    [instanceId, messageId],
  );
}

export async function listCachedMessageHeaders(
  instanceId: InstanceId,
  limit = 60,
): Promise<CachedMessageHeaderRow[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    instance_id: string;
    message_id: string;
    mailbox_id: string;
    subject: string;
    sender: string;
    received_at: string;
    unread: number;
    starred: number;
    has_attachments: number;
    conversation_id: string | null;
    updated_at: number;
  }>(
    "SELECT * FROM message_headers_cache WHERE instance_id = ? ORDER BY received_at DESC LIMIT ?",
    [instanceId, limit],
  );
  return rows.map((r) => ({
    instanceId: r.instance_id as InstanceId,
    messageId: r.message_id,
    mailboxId: r.mailbox_id,
    subject: r.subject,
    from: r.sender,
    receivedAt: r.received_at,
    unread: r.unread === 1,
    starred: r.starred === 1,
    hasAttachments: r.has_attachments === 1,
    conversationId: r.conversation_id,
    updatedAt: r.updated_at,
  }));
}
