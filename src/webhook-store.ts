import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "better-sqlite3";
import { hardenDbFilePermissions } from "./security.js";
import { isWebhookEventName, type WebhookDeliveryEventName, type WebhookEventName } from "./webhook.js";

export type WebhookRecord = {
  id: string;
  userId: string;
  name: string;
  url: string;
  events: WebhookEventName[];
  mailboxIds: string[];
  includeSubject: boolean;
  includeText: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type WebhookTarget = WebhookRecord & {
  secret: string;
};

export type WebhookDeliveryRecord = {
  id: string;
  webhookId: string;
  webhookName: string;
  event: WebhookDeliveryEventName;
  mailboxId: string | null;
  messageId: string | null;
  draftId: string | null;
  status: "ok" | "failed";
  httpStatus: number | null;
  attempts: number;
  durationMs: number;
  errorCode: string | null;
  createdAt: string;
};

type WebhookRow = {
  id: string;
  user_id: string;
  name: string;
  url: string;
  secret_cipher: string;
  events: string;
  mailbox_ids: string;
  include_subject: number;
  include_text: number;
  enabled: number;
  created_at: string;
  updated_at: string;
};

type DeliveryRow = {
  id: string;
  webhook_id: string;
  webhook_name: string | null;
  event: string;
  mailbox_id: string | null;
  message_id: string | null;
  draft_id: string | null;
  status: "ok" | "failed";
  http_status: number | null;
  attempts: number;
  duration_ms: number;
  error_code: string | null;
  created_at: string;
};

function encrypt(key: Buffer, plaintext: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decrypt(key: Buffer, encoded: string): string {
  const raw = Buffer.from(encoded, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

function parseJsonArray<T>(raw: string, guard: (v: unknown) => v is T): T[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(guard);
  } catch {
    return [];
  }
}

function present(row: WebhookRow): WebhookRecord {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    url: row.url,
    events: parseJsonArray(row.events, isWebhookEventName),
    mailboxIds: parseJsonArray(row.mailbox_ids, (v): v is string => typeof v === "string" && v.length > 0),
    includeSubject: row.include_subject === 1,
    includeText: row.include_text === 1,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class WebhookStore {
  private constructor(
    private readonly db: Database,
    private readonly key: Buffer,
  ) {}

  static async open(path: string, key: Buffer): Promise<WebhookStore> {
    if (key.length !== 32) {
      throw new Error("NX_INBOX_CREDENTIALS_KEY must encode exactly 32 bytes");
    }
    const imported = await import("better-sqlite3");
    mkdirSync(dirname(path), { recursive: true });
    const db = new imported.default(path);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 5000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_webhooks (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        secret_cipher TEXT NOT NULL,
        events TEXT NOT NULL,
        mailbox_ids TEXT NOT NULL,
        include_subject INTEGER NOT NULL DEFAULT 0,
        include_text INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_webhooks_user ON user_webhooks (user_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        event TEXT NOT NULL,
        mailbox_id TEXT,
        message_id TEXT,
        draft_id TEXT,
        status TEXT NOT NULL,
        http_status INTEGER,
        attempts INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        error_code TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_user ON webhook_deliveries (user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_hook ON webhook_deliveries (webhook_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS webhook_mail_watermarks (
        connection_id TEXT PRIMARY KEY,
        seeded_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS webhook_seen_messages (
        connection_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_seen_conn ON webhook_seen_messages (connection_id, seen_at DESC);
    `);
    hardenDbFilePermissions(path);
    return new WebhookStore(db, key);
  }

  createWebhook(input: {
    userId: string;
    name: string;
    url: string;
    secret?: string;
    events: WebhookEventName[];
    mailboxIds: string[];
    includeSubject: boolean;
    includeText: boolean;
    now?: Date;
  }): { webhook: WebhookRecord; secret: string } {
    const id = `wh_${randomUUID()}`;
    const secret = input.secret?.trim() || `whsec_${randomBytes(24).toString("hex")}`;
    const nowIso = (input.now ?? new Date()).toISOString();
    const events = [...new Set(input.events)];
    const mailboxIds = [...new Set(input.mailboxIds)];
    this.db
      .prepare(
        `INSERT INTO user_webhooks
          (id, user_id, name, url, secret_cipher, events, mailbox_ids, include_subject, include_text, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        id,
        input.userId,
        input.name,
        input.url,
        encrypt(this.key, secret),
        JSON.stringify(events),
        JSON.stringify(mailboxIds),
        input.includeSubject ? 1 : 0,
        input.includeText ? 1 : 0,
        nowIso,
        nowIso,
      );
    const webhook = this.getWebhookForUser(input.userId, id)!;
    return { webhook, secret };
  }

  updateWebhook(
    userId: string,
    id: string,
    patch: {
      name?: string;
      url?: string;
      events?: WebhookEventName[];
      mailboxIds?: string[];
      includeSubject?: boolean;
      includeText?: boolean;
      enabled?: boolean;
      now?: Date;
    },
  ): WebhookRecord | null {
    const existing = this.db
      .prepare("SELECT * FROM user_webhooks WHERE id = ? AND user_id = ?")
      .get(id, userId) as WebhookRow | undefined;
    if (!existing) return null;
    const current = present(existing);
    const nowIso = (patch.now ?? new Date()).toISOString();
    this.db
      .prepare(
        `UPDATE user_webhooks
         SET name = ?, url = ?, events = ?, mailbox_ids = ?, include_subject = ?, include_text = ?, enabled = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(
        patch.name ?? current.name,
        patch.url ?? current.url,
        JSON.stringify(patch.events ? [...new Set(patch.events)] : current.events),
        JSON.stringify(patch.mailboxIds ? [...new Set(patch.mailboxIds)] : current.mailboxIds),
        (patch.includeSubject ?? current.includeSubject) ? 1 : 0,
        (patch.includeText ?? current.includeText) ? 1 : 0,
        (patch.enabled ?? current.enabled) ? 1 : 0,
        nowIso,
        id,
        userId,
      );
    return this.getWebhookForUser(userId, id);
  }

  rotateSecret(userId: string, id: string, customSecret?: string, now?: Date): string | null {
    const existing = this.db
      .prepare("SELECT id FROM user_webhooks WHERE id = ? AND user_id = ?")
      .get(id, userId) as { id: string } | undefined;
    if (!existing) return null;
    const secret = customSecret?.trim() || `whsec_${randomBytes(24).toString("hex")}`;
    this.db
      .prepare("UPDATE user_webhooks SET secret_cipher = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .run(encrypt(this.key, secret), (now ?? new Date()).toISOString(), id, userId);
    return secret;
  }

  deleteWebhook(userId: string, id: string): boolean {
    const deleted = this.db
      .prepare("DELETE FROM user_webhooks WHERE id = ? AND user_id = ?")
      .run(id, userId).changes;
    if (deleted > 0) {
      this.db.prepare("DELETE FROM webhook_deliveries WHERE webhook_id = ? AND user_id = ?").run(id, userId);
      return true;
    }
    return false;
  }

  listWebhooksForUser(userId: string): WebhookRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM user_webhooks WHERE user_id = ? ORDER BY created_at DESC")
      .all(userId) as WebhookRow[];
    return rows.map(present);
  }

  getWebhookForUser(userId: string, id: string): WebhookRecord | null {
    const row = this.db
      .prepare("SELECT * FROM user_webhooks WHERE id = ? AND user_id = ?")
      .get(id, userId) as WebhookRow | undefined;
    return row ? present(row) : null;
  }

  getTargetForUser(userId: string, id: string): WebhookTarget | null {
    const row = this.db
      .prepare("SELECT * FROM user_webhooks WHERE id = ? AND user_id = ?")
      .get(id, userId) as WebhookRow | undefined;
    if (!row) return null;
    return { ...present(row), secret: decrypt(this.key, row.secret_cipher) };
  }

  listActiveTargetsForEvent(
    event: WebhookEventName,
    options: { userId?: string; connectionId?: string | null } = {},
  ): WebhookTarget[] {
    const rows = options.userId
      ? (this.db
          .prepare("SELECT * FROM user_webhooks WHERE enabled = 1 AND user_id = ?")
          .all(options.userId) as WebhookRow[])
      : (this.db.prepare("SELECT * FROM user_webhooks WHERE enabled = 1").all() as WebhookRow[]);

    const targets: WebhookTarget[] = [];
    for (const row of rows) {
      const record = present(row);
      if (!record.events.includes(event)) continue;
      if (
        options.connectionId &&
        record.mailboxIds.length > 0 &&
        !record.mailboxIds.includes(options.connectionId)
      ) {
        continue;
      }
      try {
        targets.push({ ...record, secret: decrypt(this.key, row.secret_cipher) });
      } catch {
      }
    }
    return targets;
  }

  listUsersWithActiveMailReceived(): Map<string, WebhookTarget[]> {
    const targets = this.listActiveTargetsForEvent("mail.received");
    const byUser = new Map<string, WebhookTarget[]>();
    for (const target of targets) {
      const list = byUser.get(target.userId) ?? [];
      list.push(target);
      byUser.set(target.userId, list);
    }
    return byUser;
  }

  recordDelivery(input: {
    id: string;
    webhookId: string;
    userId: string;
    event: WebhookDeliveryEventName;
    mailboxId?: string | null;
    messageId?: string | null;
    draftId?: string | null;
    status: "ok" | "failed";
    httpStatus: number | null;
    attempts: number;
    durationMs: number;
    errorCode: string | null;
    now?: Date;
  }): WebhookDeliveryRecord {
    const createdAt = (input.now ?? new Date()).toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO webhook_deliveries
          (id, webhook_id, user_id, event, mailbox_id, message_id, draft_id, status, http_status, attempts, duration_ms, error_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.webhookId,
        input.userId,
        input.event,
        input.mailboxId ?? null,
        input.messageId ?? null,
        input.draftId ?? null,
        input.status,
        input.httpStatus,
        input.attempts,
        input.durationMs,
        input.errorCode,
        createdAt,
      );
    this.db
      .prepare(
        `DELETE FROM webhook_deliveries
         WHERE webhook_id = ?
           AND id NOT IN (
             SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT 50
           )`,
      )
      .run(input.webhookId, input.webhookId);
    const hook = this.getWebhookForUser(input.userId, input.webhookId);
    return {
      id: input.id,
      webhookId: input.webhookId,
      webhookName: hook?.name ?? input.webhookId,
      event: input.event,
      mailboxId: input.mailboxId ?? null,
      messageId: input.messageId ?? null,
      draftId: input.draftId ?? null,
      status: input.status,
      httpStatus: input.httpStatus,
      attempts: input.attempts,
      durationMs: input.durationMs,
      errorCode: input.errorCode,
      createdAt,
    };
  }

  listDeliveriesForUser(userId: string, limit = 30): WebhookDeliveryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT d.*, w.name AS webhook_name
         FROM webhook_deliveries AS d
         LEFT JOIN user_webhooks AS w ON w.id = d.webhook_id
         WHERE d.user_id = ?
         ORDER BY d.created_at DESC
         LIMIT ?`,
      )
      .all(userId, Math.max(1, Math.min(100, limit))) as DeliveryRow[];
    return rows.map((row) => ({
      id: row.id,
      webhookId: row.webhook_id,
      webhookName: row.webhook_name ?? row.webhook_id,
      event: row.event as WebhookDeliveryEventName,
      mailboxId: row.mailbox_id,
      messageId: row.message_id,
      draftId: row.draft_id,
      status: row.status,
      httpStatus: row.http_status,
      attempts: row.attempts,
      durationMs: row.duration_ms,
      errorCode: row.error_code,
      createdAt: row.created_at,
    }));
  }

  isConnectionSeeded(connectionId: string): boolean {
    const row = this.db
      .prepare("SELECT connection_id FROM webhook_mail_watermarks WHERE connection_id = ?")
      .get(connectionId) as { connection_id: string } | undefined;
    return !!row;
  }

  claimNewMessages(
    connectionId: string,
    messageIds: string[],
    options: { now?: Date } = {},
  ): { seeded: boolean; newMessageIds: string[] } {
    const nowIso = (options.now ?? new Date()).toISOString();
    const tx = this.db.transaction(() => {
      const insertSeen = this.db.prepare(
        "INSERT OR IGNORE INTO webhook_seen_messages (connection_id, message_id, seen_at) VALUES (?, ?, ?)",
      );
      const alreadySeeded = this.isConnectionSeeded(connectionId);
      const newlySeen: string[] = [];
      for (const id of messageIds) {
        if (!id) continue;
        const result = insertSeen.run(connectionId, id, nowIso);
        if (result.changes === 1) newlySeen.push(id);
      }
      if (!alreadySeeded) {
        this.db
          .prepare("INSERT OR IGNORE INTO webhook_mail_watermarks (connection_id, seeded_at) VALUES (?, ?)")
          .run(connectionId, nowIso);
      }
      this.db
        .prepare(
          `DELETE FROM webhook_seen_messages
           WHERE connection_id = ?
             AND message_id NOT IN (
               SELECT message_id FROM webhook_seen_messages WHERE connection_id = ? ORDER BY seen_at DESC LIMIT 2000
             )`,
        )
        .run(connectionId, connectionId);
      return alreadySeeded
        ? { seeded: false, newMessageIds: newlySeen }
        : { seeded: true, newMessageIds: [] };
    });
    return tx.immediate();
  }

  close(): void {
    this.db.close();
  }
}
