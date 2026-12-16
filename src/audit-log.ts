import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "better-sqlite3";
import { hardenDbFilePermissions } from "./security.js";

export type AuditWrite = {
  at: string;
  action: string;
  tool: string;
  actor: string;
  metadata: string;
};

export type AuditListItem = {
  at: string;
  action: string;
  tool: string;
  actor: string;
  mailboxId: string | null;
  draftId: string | null;
  reason: string | null;
};

type AuditRow = AuditWrite;

const AUDIT_TABLE = `
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    action TEXT NOT NULL,
    tool TEXT NOT NULL,
    actor TEXT NOT NULL,
    metadata TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_audit_actor_id ON audit (actor, id DESC);
`;

function pickString(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function presentAuditRow(row: AuditRow): AuditListItem {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.metadata);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      metadata = parsed as Record<string, unknown>;
  } catch {
    metadata = {};
  }
  return {
    at: row.at,
    action: row.action,
    tool: row.tool,
    actor: row.actor,
    mailboxId: pickString(metadata, "mailboxId"),
    draftId: pickString(metadata, "draftId"),
    reason: pickString(metadata, "reason"),
  };
}

export class AuditLog {
  private readonly insert;

  private constructor(private readonly db: Database) {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 5000");
    db.exec(AUDIT_TABLE);
    this.insert = db.prepare(
      "INSERT INTO audit (at, action, tool, actor, metadata) VALUES (?, ?, ?, ?, ?)",
    );
  }

  static async open(path: string): Promise<AuditLog> {
    const imported = await import("better-sqlite3");
    mkdirSync(dirname(path), { recursive: true });
    const log = new AuditLog(new imported.default(path));
    hardenDbFilePermissions(path);
    return log;
  }

  write(record: AuditWrite): void {
    this.insert.run(record.at, record.action, record.tool, record.actor, record.metadata);
  }

  list(filter: {
    actor?: string;
    action?: string;
    since?: string;
    before?: string;
    limit: number;
  }): AuditListItem[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.actor) {
      clauses.push("actor = ?");
      params.push(filter.actor);
    }
    if (filter.action) {
      clauses.push("action = ?");
      params.push(filter.action);
    }
    if (filter.since) {
      clauses.push("at >= ?");
      params.push(filter.since);
    }
    if (filter.before) {
      clauses.push("at < ?");
      params.push(filter.before);
    }
    params.push(filter.limit);
    const whereClause = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT at, action, tool, actor, metadata FROM audit${whereClause} ORDER BY id DESC LIMIT ?`,
      )
      .all(...params) as AuditRow[];
    return rows.map(presentAuditRow);
  }

  close(): void {
    this.db.close();
  }
}
