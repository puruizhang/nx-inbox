import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "better-sqlite3";
import { hardenDbFilePermissions } from "./security.js";
import addressparser from "nodemailer/lib/addressparser/index.js";
import {
  ATTACHMENT_BYTE_LIMIT,
  ATTACHMENT_TOTAL_LIMIT,
  MAX_DRAFT_ATTACHMENTS,
  type DraftAttachmentInput,
  type DraftInput,
} from "./providers.js";

export type DraftStatus = "prepared" | "rejected" | "expired" | "sending" | "send_unknown" | "sent";

export type DraftSource = "web" | "mcp";

export type PreparedDraft = {
  draftId: string;
  status: DraftStatus;
  expiresAt: string;
  dryRun: boolean;
  confirmationRequired: true;
  created?: boolean;
  replyToMessageId?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
};

export type DraftSnapshot = {
  id: string;
  owner: string;
  mailboxId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  attachments?: DraftAttachmentInput[];
  createdAt: string;
  expiresAt: string;
  dryRun: boolean;
  status: DraftStatus;
  icalendar?: string;
  replyToMessageId?: string;
  replyToMailboxId?: string;
  replyInReplyTo?: string;
  replyReferences?: string[];
  replyThreadId?: string;
  rejectReason?: string | null;
};

export type DraftListItem = {
  id: string;
  mailboxId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  createdAt: string;
  expiresAt: string;
  dryRun: boolean;
  status: DraftStatus;
  source: DraftSource | "unknown";
  owner: string;
  rejectReason: string | null;
};

export type BeginSendOutcome =
  | { kind: "begin" }
  | { kind: "already-sent"; providerMessageId: string }
  | { kind: "in-progress" }
  | { kind: "send-unknown" }
  | { kind: "not-sendable" }
  | { kind: "duplicate" }
  | { kind: "quota-exceeded" }
  | null;

export type SendChecks = {
  duplicateSince: Date;
  quotaSince: Date;
  hourlyLimit: number;
  mailboxKey?: string;
};

export class DraftStoreUnavailableError extends Error {
  constructor() {
    super("draft store is unavailable");
    this.name = "DraftStoreUnavailableError";
  }
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("idempotency_conflict");
    this.name = "IdempotencyConflictError";
  }
}

export class DraftValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DraftValidationError";
  }
}

type DraftRow = {
  id: string;
  owner: string;
  mailbox_id: string;
  recipients_to: string;
  recipients_cc: string;
  recipients_bcc: string;
  subject_cipher: string | null;
  text_cipher: string | null;
  attachments_cipher?: string | null;
  status: string;
  created_at: string;
  expires_at: string;
  dry_run: number;
  provider_message_id?: string | null;
  sending_started_at?: string | null;
  sent_at?: string | null;
  source?: string | null;
  ical_cipher?: string | null;
  reply_to_message_id?: string | null;
  reply_to_mailbox_id?: string | null;
  reply_in_reply_to?: string | null;
  reply_references?: string | null;
  reply_thread_id?: string | null;
  reject_reason?: string | null;
};

const DRAFT_TABLE = `
  CREATE TABLE IF NOT EXISTS drafts (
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
    source TEXT,
    expiry_notified INTEGER NOT NULL DEFAULT 0
  )
`;

const DRAFT_IDEMPOTENCY_INDEX = `
  CREATE UNIQUE INDEX IF NOT EXISTS drafts_owner_idempotency
  ON drafts (owner, idempotency_key)
  WHERE idempotency_key IS NOT NULL
`;

const DRAFT_QUERY_INDEXES = `
  CREATE INDEX IF NOT EXISTS drafts_owner_created
  ON drafts (owner, created_at DESC);
  CREATE INDEX IF NOT EXISTS drafts_status_mailbox_created
  ON drafts (status, mailbox_id, created_at DESC);
`;

const EXPIRY_GRACE_MS = 30 * 60 * 1000;
const CIPHER_PURGE_AFTER_MS = 24 * 60 * 60 * 1000;
export const STALE_SENDING_MS = 5 * 60 * 1000;

function normalizeAddresses(value: string[]): string[] {
  if (value.some((item) => /[\r\n\0]/.test(item))) {
    throw new DraftValidationError("recipient addresses must not contain control characters");
  }
  return [...new Set(value.map((item) => item.trim()).filter(Boolean))].sort();
}

function validAddress(value: string): boolean {
  const parsed = addressparser(value);
  if (parsed.length !== 1 || !("address" in parsed[0])) return false;
  const address = parsed[0].address;
  if (!address) return false;
  const display = value.match(/^(?:"(?:[^"\\]|\\.)*"|[^<>";,]+)\s*<([^<>]+)>$/);
  if (value !== address && display?.[1].trim() !== address) return false;
  const at = address.lastIndexOf("@");
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  return at > 0 && local.length <= 64 && address.length <= 254 &&
    /^(?:[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*|"(?:[^"\\]|\\.)+")$/i.test(local) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain);
}

function attachmentDigest(attachment: DraftAttachmentInput): {
  name: string;
  contentType: string;
  sha256: string;
} {
  return {
    name: attachment.name,
    contentType: attachment.contentType,
    sha256: createHash("sha256").update(Buffer.from(attachment.contentBase64, "base64")).digest("hex"),
  };
}

export function normalizedContentHash(input: {
  mailboxId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  icalendar?: string;
  replyToMessageId?: string;
  replyToMailboxId?: string;
  attachments?: DraftAttachmentInput[];
}): string {
  const canonical: Record<string, unknown> = {
    mailboxId: input.mailboxId.trim(),
    to: normalizeAddresses(input.to),
    cc: normalizeAddresses(input.cc),
    bcc: normalizeAddresses(input.bcc),
    subject: input.subject,
    text: input.text,
    attachments: (input.attachments ?? []).map(attachmentDigest),
  };
  if (input.icalendar) canonical.icalendar = input.icalendar;
  if (input.replyToMessageId) canonical.replyToMessageId = input.replyToMessageId;
  if (input.replyToMailboxId) canonical.replyToMailboxId = input.replyToMailboxId;
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function normalizeDraftAttachments(
  value: DraftAttachmentInput[] | undefined,
): DraftAttachmentInput[] {
  const items = value ?? [];
  if (items.length > MAX_DRAFT_ATTACHMENTS)
    throw new DraftValidationError(`附件不能超过 ${MAX_DRAFT_ATTACHMENTS} 个`);
  let total = 0;
  return items.map((item) => {
    const name = item.name.replace(/\\/g, "/").split("/").pop()?.replace(/[\r\n\0"]/g, "").trim().slice(0, 180) ?? "";
    if (!name) throw new DraftValidationError("附件缺少文件名");
    const encoded = item.contentBase64.replace(/\s+/g, "");
    if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
      throw new DraftValidationError(`附件「${name}」内容无效`);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length === 0) throw new DraftValidationError(`附件「${name}」内容为空`);
    if (bytes.length > ATTACHMENT_BYTE_LIMIT)
      throw new DraftValidationError(`附件「${name}」超过 10 MB 上限`);
    total += bytes.length;
    if (total > ATTACHMENT_TOTAL_LIMIT)
      throw new DraftValidationError("附件合计超过 20 MB 上限");
    return {
      name,
      contentType: item.contentType?.trim() || "application/octet-stream",
      contentBase64: bytes.toString("base64"),
    };
  });
}

function decodeReferences(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

function decodeAttachments(key: Buffer, packed: string | null | undefined): DraftAttachmentInput[] {
  if (!packed) return [];
  try {
    const parsed: unknown = JSON.parse(decrypt(key, packed));
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const record = item as { name?: unknown; contentType?: unknown; contentBase64?: unknown };
      if (typeof record.name !== "string" || typeof record.contentBase64 !== "string") return [];
      return [
        {
          name: record.name,
          contentType: typeof record.contentType === "string" ? record.contentType : "application/octet-stream",
          contentBase64: record.contentBase64,
        },
      ];
    });
  } catch {
    return [];
  }
}

function encrypt(key: Buffer, value: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decrypt(key: Buffer, packed: string): string {
  const blob = Buffer.from(packed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
  decipher.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString("utf8");
}

export class DraftStore {
  private readonly db: Database;
  private readonly key: Buffer;

  private constructor(db: Database, key: Buffer) {
    this.db = db;
    this.key = key;
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 5000");
    db.exec(DRAFT_TABLE);
    db.exec(DRAFT_IDEMPOTENCY_INDEX);
    db.exec(DRAFT_QUERY_INDEXES);
    this.migrateColumns();
  }

  private migrateColumns(): void {
    const columns = (
      this.db.prepare("PRAGMA table_info(drafts)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    if (!columns.includes("sent_at")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN sent_at TEXT");
    }
    if (!columns.includes("source")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN source TEXT");
    }
    if (!columns.includes("ical_cipher")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN ical_cipher TEXT");
    }
    if (!columns.includes("reply_to_message_id")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN reply_to_message_id TEXT");
    }
    if (!columns.includes("reply_to_mailbox_id")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN reply_to_mailbox_id TEXT");
    }
    if (!columns.includes("reply_in_reply_to")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN reply_in_reply_to TEXT");
    }
    if (!columns.includes("reply_references")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN reply_references TEXT");
    }
    if (!columns.includes("reply_thread_id")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN reply_thread_id TEXT");
    }
    if (!columns.includes("attachments_cipher")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN attachments_cipher TEXT");
    }
    if (!columns.includes("reject_reason")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN reject_reason TEXT");
    }
    if (!columns.includes("expiry_notified")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN expiry_notified INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.includes("sending_started_at")) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN sending_started_at TEXT");
    }
  }

  static async open(path: string, key: Buffer): Promise<DraftStore> {
    if (key.length !== 32) throw new DraftStoreUnavailableError();
    try {
      const imported = await import("better-sqlite3");
      mkdirSync(dirname(path), { recursive: true });
      const instance = new DraftStore(new imported.default(path), key);
      instance.recoverStaleSending(new Date());
      hardenDbFilePermissions(path);
      return instance;
    } catch (error) {
      if (error instanceof DraftStoreUnavailableError) throw error;
      throw new DraftStoreUnavailableError();
    }
  }

  createDraft(params: {
    owner: string;
    input: DraftInput;
    idempotencyKey: string;
    now: Date;
    dryRun: boolean;
    source?: DraftSource;
  }): PreparedDraft {
    const { owner, input, idempotencyKey, now, dryRun } = params;
    const to = normalizeAddresses(input.to);
    const cc = normalizeAddresses(input.cc ?? []);
    const bcc = normalizeAddresses(input.bcc ?? []);
    if (
      !input.mailboxId ||
      to.length === 0 ||
      !input.subject.trim() ||
      !input.text.trim()
    )
      throw new DraftValidationError("mailboxId, to, subject and text are required");
    if (![...to, ...cc, ...bcc].every(validAddress)) {
      throw new DraftValidationError("invalid recipient address");
    }
    const attachments = normalizeDraftAttachments(input.attachments);
    const contentHash = normalizedContentHash({
      mailboxId: input.mailboxId,
      to,
      cc,
      bcc,
      subject: input.subject,
      text: input.text,
      attachments,
      ...(input.icalendar ? { icalendar: input.icalendar } : {}),
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      ...(input.replyToMailboxId ? { replyToMailboxId: input.replyToMailboxId } : {}),
    });
    const tx = this.db.transaction((): PreparedDraft => {
      if (idempotencyKey) {
        const existing = this.findRowByIdempotencyKey(owner, idempotencyKey);
        if (existing) {
          if (existing.content_hash !== contentHash)
            throw new IdempotencyConflictError();
          const existingRefs = decodeReferences(existing.reply_references);
          return {
            draftId: existing.id,
            status: this.effectiveStatus(existing, now.getTime()),
            expiresAt: existing.expires_at,
            dryRun: !!existing.dry_run,
            confirmationRequired: true,
            created: false,
            ...(existing.reply_to_message_id ? { replyToMessageId: existing.reply_to_message_id } : {}),
            ...(existing.reply_in_reply_to ? { inReplyTo: existing.reply_in_reply_to } : {}),
            ...(existingRefs.length ? { references: existingRefs } : {}),
            ...(existing.reply_thread_id ? { threadId: existing.reply_thread_id } : {}),
          };
        }
      }
      const id = `draft_${randomUUID()}`;
      const createdAt = now;
      const expiresAt = new Date(now.getTime() + EXPIRY_GRACE_MS);
      const replyReferences = input.replyReferences?.length ? input.replyReferences : undefined;
      this.db
        .prepare(
          "INSERT INTO drafts (id, owner, mailbox_id, recipients_to, recipients_cc, recipients_bcc, subject_cipher, text_cipher, attachments_cipher, status, created_at, expires_at, dry_run, idempotency_key, content_hash, source, ical_cipher, reply_to_message_id, reply_to_mailbox_id, reply_in_reply_to, reply_references, reply_thread_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          owner,
          input.mailboxId,
          JSON.stringify(to),
          JSON.stringify(cc),
          JSON.stringify(bcc),
          encrypt(this.key, input.subject),
          encrypt(this.key, input.text),
          attachments.length ? encrypt(this.key, JSON.stringify(attachments)) : null,
          createdAt.toISOString(),
          expiresAt.toISOString(),
          dryRun ? 1 : 0,
          idempotencyKey || null,
          contentHash,
          params.source ?? "web",
          input.icalendar ? encrypt(this.key, input.icalendar) : null,
          input.replyToMessageId || null,
          input.replyToMailboxId || null,
          input.replyInReplyTo || null,
          replyReferences ? JSON.stringify(replyReferences) : null,
          input.replyThreadId || null,
        );
      return {
        draftId: id,
        status: "prepared",
        expiresAt: expiresAt.toISOString(),
        dryRun,
        confirmationRequired: true,
        created: true,
        ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        ...(input.replyInReplyTo ? { inReplyTo: input.replyInReplyTo } : {}),
        ...(replyReferences ? { references: replyReferences } : {}),
        ...(input.replyThreadId ? { threadId: input.replyThreadId } : {}),
      };
    });
    return tx.immediate();
  }

  getDraft(owner: string, draftId: string, now: Date): DraftSnapshot | null {
    let row = this.db
      .prepare("SELECT * FROM drafts WHERE id = ? AND owner = ?")
      .get(draftId, owner) as DraftRow | undefined;
    if (!row) return null;
    if (this.shouldPurge(row, now.getTime())) {
      this.purgeCiphertext(row.id);
      row = this.db
        .prepare("SELECT * FROM drafts WHERE id = ? AND owner = ?")
        .get(draftId, owner) as DraftRow | undefined;
      if (!row) return null;
    }
    return this.snapshot(row, now.getTime());
  }

  getDraftById(draftId: string, now: Date): DraftSnapshot | null {
    let row = this.db.prepare("SELECT * FROM drafts WHERE id = ?").get(draftId) as DraftRow | undefined;
    if (!row) return null;
    if (this.shouldPurge(row, now.getTime())) {
      this.purgeCiphertext(row.id);
      row = this.db.prepare("SELECT * FROM drafts WHERE id = ?").get(draftId) as DraftRow | undefined;
      if (!row) return null;
    }
    return this.snapshot(row, now.getTime());
  }

  listDrafts(
    owner: string,
    now: Date,
    filter: { status?: DraftStatus; mailboxId?: string } = {},
  ): DraftListItem[] {
    const clauses = ["owner = ?"];
    const params: string[] = [owner];
    if (filter.mailboxId) {
      clauses.push("mailbox_id = ?");
      params.push(filter.mailboxId);
    }
    const nowIso = now.toISOString();
    if (filter.status === "prepared") {
      clauses.push("status = 'prepared'");
      clauses.push("expires_at > ?");
      params.push(nowIso);
    } else if (filter.status === "expired") {
      clauses.push("status = 'prepared'");
      clauses.push("expires_at <= ?");
      params.push(nowIso);
    } else if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const rows = this.db
      .prepare(
        `SELECT id, owner, mailbox_id, recipients_to, recipients_cc, recipients_bcc, subject_cipher, status, created_at, expires_at, dry_run, source, reject_reason FROM drafts WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC`,
      )
      .all(...params) as DraftRow[];
    return rows.map((row) => this.listItem(row, now.getTime()));
  }

  listDraftsForMailboxKeys(
    keys: string[],
    now: Date,
    filter: { status?: DraftStatus; excludeOwner?: string } = {},
  ): DraftListItem[] {
    const unique = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
    if (unique.length === 0) return [];
    const clauses = unique.map(() => "(mailbox_id = ? OR mailbox_id LIKE ? ESCAPE '\\')");
    const params: string[] = [];
    for (const key of unique) {
      params.push(key, `${key.replace(/[\\%_]/g, (char) => `\\${char}`)}-%`);
    }
    const where = [`(${clauses.join(" OR ")})`];
    if (filter.excludeOwner) {
      where.push("owner != ?");
      params.push(filter.excludeOwner);
    }
    const nowIso = now.toISOString();
    if (filter.status === "prepared") {
      where.push("status = 'prepared'");
      where.push("expires_at > ?");
      params.push(nowIso);
    } else if (filter.status === "expired") {
      where.push("status = 'prepared'");
      where.push("expires_at <= ?");
      params.push(nowIso);
    } else if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    const rows = this.db
      .prepare(
        `SELECT id, owner, mailbox_id, recipients_to, recipients_cc, recipients_bcc, subject_cipher, status, created_at, expires_at, dry_run, source, reject_reason FROM drafts WHERE ${where.join(" AND ")} ORDER BY created_at DESC`,
      )
      .all(...params) as DraftRow[];
    return rows.map((row) => this.listItem(row, now.getTime()));
  }

  rejectDraft(owner: string, draftId: string, now: Date, reason?: string | null): DraftSnapshot | "not-rejectable" | null {
    const row = this.db
      .prepare("SELECT * FROM drafts WHERE id = ? AND owner = ?")
      .get(draftId, owner) as DraftRow | undefined;
    if (!row) return null;
    if (row.status === "rejected") return this.snapshot(row, now.getTime());
    if (row.status !== "prepared") return "not-rejectable";
    const expiresAtMs = Date.parse(row.expires_at);
    if (expiresAtMs <= now.getTime()) return "not-rejectable";
    this.db
      .prepare("UPDATE drafts SET status = 'rejected', reject_reason = ? WHERE id = ?")
      .run(reason ?? null, row.id);
    return this.snapshot({ ...row, status: "rejected", reject_reason: reason ?? null }, now.getTime());
  }

  claimExpiringDrafts(now: Date, withinMs: number): DraftListItem[] {
    const nowIso = now.toISOString();
    const cutoffIso = new Date(now.getTime() + Math.max(0, withinMs)).toISOString();
    const tx = this.db.transaction((): DraftListItem[] => {
      const rows = this.db
        .prepare(
          `SELECT id, owner, mailbox_id, recipients_to, recipients_cc, recipients_bcc, subject_cipher, status, created_at, expires_at, dry_run, source, reject_reason
           FROM drafts
           WHERE status = 'prepared'
             AND expiry_notified = 0
             AND expires_at > ?
             AND expires_at <= ?
           ORDER BY expires_at ASC`,
        )
        .all(nowIso, cutoffIso) as DraftRow[];
      if (rows.length === 0) return [];
      const mark = this.db.prepare("UPDATE drafts SET expiry_notified = 1 WHERE id = ?");
      for (const row of rows) {
        mark.run(row.id);
      }
      return rows.map((row) => this.listItem(row, now.getTime()));
    });
    return tx.immediate();
  }

  countRowsForOwner(owner: string): number {
    return (
      this.db.prepare("SELECT COUNT(*) AS count FROM drafts WHERE owner = ?").get(owner) as {
        count: number;
      }
    ).count;
  }

  recoverStaleSending(now: Date = new Date()): number {
    const cutoff = new Date(now.getTime() - STALE_SENDING_MS).toISOString();
    return this.db
      .prepare(
        `UPDATE drafts
         SET status = 'send_unknown',
             sent_at = COALESCE(sent_at, sending_started_at, created_at)
         WHERE status = 'sending'
           AND COALESCE(sending_started_at, created_at) < ?`,
      )
      .run(cutoff).changes;
  }

  beginSend(owner: string, draftId: string, now: Date, checks?: SendChecks): BeginSendOutcome {
    return this.db.transaction((): BeginSendOutcome => {
      this.recoverStaleSending(now);
      const row = this.db
        .prepare("SELECT * FROM drafts WHERE id = ? AND owner = ?")
        .get(draftId, owner) as DraftRow | undefined;
      if (!row) return null;
      const status = this.effectiveStatus(row, now.getTime());
      if (status === "sent")
        return { kind: "already-sent", providerMessageId: row.provider_message_id ?? "" };
      if (status === "sending") return { kind: "in-progress" };
      if (status === "send_unknown") return { kind: "send-unknown" };
      if (status !== "prepared") return { kind: "not-sendable" };
      if (checks) {
        if (this.hasRecentExactDuplicate(owner, draftId, checks.duplicateSince)) return { kind: "duplicate" };
        const used = checks.mailboxKey === undefined
          ? this.submissionsSince(owner, checks.quotaSince)
          : this.submissionsSinceMailbox(checks.mailboxKey, checks.quotaSince);
        if (used >= checks.hourlyLimit) return { kind: "quota-exceeded" };
      }
      const changes = this.db
        .prepare(
          "UPDATE drafts SET status = 'sending', sending_started_at = ? WHERE id = ? AND owner = ? AND status = 'prepared'",
        )
        .run(now.toISOString(), draftId, owner).changes;
      return changes === 1 ? { kind: "begin" } : { kind: "in-progress" };
    }).immediate();
  }

  completeSend(
    owner: string,
    draftId: string,
    providerMessageId: string,
    now: Date,
  ): void {
    this.db
      .prepare(
        "UPDATE drafts SET status = 'sent', provider_message_id = ?, sent_at = ?, subject_cipher = NULL, text_cipher = NULL, attachments_cipher = NULL, ical_cipher = NULL WHERE id = ? AND owner = ?",
      )
      .run(providerMessageId, now.toISOString(), draftId, owner);
  }

  abortSend(owner: string, draftId: string): void {
    this.db
      .prepare(
        "UPDATE drafts SET status = 'prepared', sending_started_at = NULL WHERE id = ? AND owner = ? AND status = 'sending'",
      )
      .run(draftId, owner);
  }

  markSendUnknown(owner: string, draftId: string, now: Date): void {
    this.db
      .prepare(
        "UPDATE drafts SET status = 'send_unknown', sent_at = ? WHERE id = ? AND owner = ? AND status = 'sending'",
      )
      .run(now.toISOString(), draftId, owner);
  }

  sentProviderMessageId(owner: string, draftId: string): string | null {
    const row = this.db
      .prepare(
        "SELECT provider_message_id FROM drafts WHERE id = ? AND owner = ? AND status = 'sent'",
      )
      .get(draftId, owner) as { provider_message_id?: string | null } | undefined;
    return row?.provider_message_id ?? null;
  }

  hasRecentExactDuplicate(owner: string, draftId: string, since: Date): boolean {
    const sinceIso = since.toISOString();
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM drafts AS current
         WHERE current.id = ? AND current.owner = ?
           AND EXISTS (
             SELECT 1 FROM drafts AS prior
             WHERE prior.owner = current.owner
               AND prior.id != current.id
               AND prior.content_hash = current.content_hash
               AND (
                 (prior.status IN ('sent', 'send_unknown') AND COALESCE(prior.sent_at, prior.created_at) >= ?)
                 OR (prior.status = 'sending' AND COALESCE(prior.sending_started_at, prior.created_at) >= ?)
               )
           )`,
      )
      .get(draftId, owner, sinceIso, sinceIso) as { hit: number } | undefined;
    return !!row;
  }

  submissionsSince(owner: string, since: Date): number {
    const sinceIso = since.toISOString();
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM drafts
           WHERE owner = ?
             AND (
               (status IN ('sent', 'send_unknown') AND COALESCE(sent_at, created_at) >= ?)
               OR (status = 'sending' AND COALESCE(sending_started_at, created_at) >= ?)
             )`,
        )
        .get(owner, sinceIso, sinceIso) as { count: number }
    ).count;
  }

  submissionsSinceMailbox(mailboxKey: string, since: Date): number {
    const sinceIso = since.toISOString();
    const prefix = `${mailboxKey.replace(/[\\%_]/g, (char) => `\\${char}`)}-%`;
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM drafts
           WHERE (
               (status IN ('sent', 'send_unknown') AND COALESCE(sent_at, created_at) >= ?)
               OR (status = 'sending' AND COALESCE(sending_started_at, created_at) >= ?)
             )
             AND (mailbox_id = ? OR mailbox_id LIKE ? ESCAPE '\\')`,
        )
        .get(sinceIso, sinceIso, mailboxKey, prefix) as { count: number }
    ).count;
  }

  close(): void {
    this.db.close();
  }

  private findRowByIdempotencyKey(owner: string, idempotencyKey: string): (DraftRow & { content_hash: string }) | undefined {
    return this.db
      .prepare("SELECT * FROM drafts WHERE owner = ? AND idempotency_key = ?")
      .get(owner, idempotencyKey) as (DraftRow & { content_hash: string }) | undefined;
  }

  private effectiveStatus(row: DraftRow, nowMs: number): DraftStatus {
    if (row.status === "prepared" && Date.parse(row.expires_at) <= nowMs) return "expired";
    return row.status as DraftStatus;
  }

  private shouldPurge(row: DraftRow, nowMs: number): boolean {
    return (
      (row.status === "prepared" || row.status === "sending" || row.status === "send_unknown") &&
      Date.parse(row.expires_at) + CIPHER_PURGE_AFTER_MS <= nowMs
    );
  }

  private purgeCiphertext(id: string): void {
    this.db
      .prepare(
        "UPDATE drafts SET subject_cipher = NULL, text_cipher = NULL, attachments_cipher = NULL, ical_cipher = NULL WHERE id = ?",
      )
      .run(id);
  }

  private listItem(row: DraftRow, nowMs: number): DraftListItem {
    const source = row.source === "web" || row.source === "mcp" ? row.source : "unknown";
    return {
      id: row.id,
      mailboxId: row.mailbox_id,
      to: JSON.parse(row.recipients_to) as string[],
      cc: JSON.parse(row.recipients_cc) as string[],
      bcc: JSON.parse(row.recipients_bcc) as string[],
      subject: row.subject_cipher ? decrypt(this.key, row.subject_cipher) : "",
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      dryRun: !!row.dry_run,
      status: this.effectiveStatus(row, nowMs),
      source,
      owner: row.owner,
      rejectReason: row.reject_reason ?? null,
    };
  }

  private snapshot(row: DraftRow, nowMs: number): DraftSnapshot {
    return {
      id: row.id,
      owner: row.owner,
      mailboxId: row.mailbox_id,
      to: JSON.parse(row.recipients_to) as string[],
      cc: JSON.parse(row.recipients_cc) as string[],
      bcc: JSON.parse(row.recipients_bcc) as string[],
      subject: row.subject_cipher ? decrypt(this.key, row.subject_cipher) : "",
      text: row.text_cipher ? decrypt(this.key, row.text_cipher) : "",
      attachments: decodeAttachments(this.key, row.attachments_cipher),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      dryRun: !!row.dry_run,
      status: this.effectiveStatus(row, nowMs),
      ...(row.ical_cipher ? { icalendar: decrypt(this.key, row.ical_cipher) } : {}),
      ...(row.reply_to_message_id ? { replyToMessageId: row.reply_to_message_id } : {}),
      ...(row.reply_to_mailbox_id ? { replyToMailboxId: row.reply_to_mailbox_id } : {}),
      ...(row.reply_in_reply_to ? { replyInReplyTo: row.reply_in_reply_to } : {}),
      ...(() => {
        const refs = decodeReferences(row.reply_references);
        return refs.length ? { replyReferences: refs } : {};
      })(),
      ...(row.reply_thread_id ? { replyThreadId: row.reply_thread_id } : {}),
      rejectReason: row.reject_reason ?? null,
    };
  }
}
