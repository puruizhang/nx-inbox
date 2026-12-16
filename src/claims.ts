import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { hardenDbFilePermissions } from "./security.js";

export type ClaimCandidate = { messageId: string; mailboxId: string };

export type InboxClaim = {
  claimId: string;
  messageId: string;
  mailboxId: string;
  consumer: string;
  leasedUntil: string;
};

const CLAIM_TABLE = `
  CREATE TABLE IF NOT EXISTS message_claims (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    consumer TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    status TEXT NOT NULL,
    leased_until INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    completed_at TEXT
  )
`;

const CLAIM_INDEX = `
  CREATE UNIQUE INDEX IF NOT EXISTS message_claims_actor_message
  ON message_claims (actor, message_id)
`;

type ClaimRow = {
  id: string;
  actor: string;
  consumer: string;
  mailbox_id: string;
  message_id: string;
  status: string;
  leased_until: number;
};

export type CompleteResult = "ok" | "not_found" | "lease_expired" | "consumer_mismatch";

const activeClaimStores = new Set<ClaimStore>();

export function closeClaimStore(): void {
  for (const store of [...activeClaimStores]) {
    store.close();
  }
  activeClaimStores.clear();
}

export class ClaimStore {
  private closed = false;

  private constructor(private readonly db: Database) {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 5000");
    db.exec(CLAIM_TABLE);
    db.exec(CLAIM_INDEX);
  }

  static async open(path: string): Promise<ClaimStore | null> {
    try {
      const imported = await import("better-sqlite3");
      if (path !== ":memory:") {
        mkdirSync(dirname(path), { recursive: true });
      }
      const store = new ClaimStore(new imported.default(path));
      hardenDbFilePermissions(path);
      activeClaimStores.add(store);
      return store;
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    activeClaimStores.delete(this);
    this.db.close();
  }

  claim(input: {
    actor: string;
    consumer: string;
    candidates: ClaimCandidate[];
    now: Date;
    leaseMs: number;
    limit: number;
  }): InboxClaim[] {
    const nowMs = input.now.getTime();
    const run = this.db.transaction(() => {
      const claimed: InboxClaim[] = [];
      const select = this.db.prepare(
        "SELECT id, actor, consumer, mailbox_id, message_id, status, leased_until FROM message_claims WHERE actor = ? AND message_id = ?",
      );
      const insert = this.db.prepare(
        "INSERT INTO message_claims (id, actor, consumer, mailbox_id, message_id, status, leased_until, created_at) VALUES (?, ?, ?, ?, ?, 'leased', ?, ?)",
      );
      const renew = this.db.prepare(
        "UPDATE message_claims SET consumer = ?, mailbox_id = ?, status = 'leased', leased_until = ?, completed_at = NULL WHERE id = ?",
      );
      for (const candidate of input.candidates) {
        if (claimed.length >= input.limit) break;
        if (!candidate.messageId || !candidate.mailboxId) continue;
        const row = select.get(input.actor, candidate.messageId) as ClaimRow | undefined;
        if (row?.status === "completed") continue;
        if (row && row.status === "leased" && row.leased_until > nowMs) {
          if (row.consumer !== input.consumer) continue;
          claimed.push(present(row));
          continue;
        }
        const leasedUntil = nowMs + input.leaseMs;
        if (row) {
          renew.run(input.consumer, candidate.mailboxId, leasedUntil, row.id);
          claimed.push({
            claimId: row.id,
            messageId: candidate.messageId,
            mailboxId: candidate.mailboxId,
            consumer: input.consumer,
            leasedUntil: new Date(leasedUntil).toISOString(),
          });
          continue;
        }
        const id = `claim_${randomUUID()}`;
        insert.run(
          id,
          input.actor,
          input.consumer,
          candidate.mailboxId,
          candidate.messageId,
          leasedUntil,
          input.now.toISOString(),
        );
        claimed.push({
          claimId: id,
          messageId: candidate.messageId,
          mailboxId: candidate.mailboxId,
          consumer: input.consumer,
          leasedUntil: new Date(leasedUntil).toISOString(),
        });
      }
      return claimed;
    });
    return run();
  }

  complete(input: { actor: string; consumer: string; claimId: string; now: Date; mailboxAllowed?: (mailboxId: string) => boolean }): CompleteResult {
    const row = this.db
      .prepare(
        "SELECT id, actor, consumer, mailbox_id, message_id, status, leased_until FROM message_claims WHERE id = ? AND actor = ?",
      )
      .get(input.claimId, input.actor) as ClaimRow | undefined;
    if (!row) return "not_found";
    if (input.mailboxAllowed && !input.mailboxAllowed(row.mailbox_id)) return "not_found";
    if (row.consumer !== input.consumer) return "consumer_mismatch";
    if (row.status === "completed") return "ok";
    if (row.leased_until <= input.now.getTime()) return "lease_expired";
    this.db
      .prepare("UPDATE message_claims SET status = 'completed', completed_at = ? WHERE id = ?")
      .run(input.now.toISOString(), row.id);
    return "ok";
  }
}

function present(row: ClaimRow): InboxClaim {
  return {
    claimId: row.id,
    messageId: row.message_id,
    mailboxId: row.mailbox_id,
    consumer: row.consumer,
    leasedUntil: new Date(row.leased_until).toISOString(),
  };
}
