import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "better-sqlite3";
import { hardenDbFilePermissions } from "./security.js";
import {
  assertSafeWebhookUrl,
  postPinnedWebhook,
  resolveSafeWebhookUrl,
  WebhookUrlError,
  type DnsLookupFn,
  type ResolvedWebhookUrl,
} from "./webhook.js";

export const MOBILE_PUSH_TRANSPORTS = ["apns_relay", "fcm_relay", "unifiedpush"] as const;
export type MobilePushTransport = (typeof MOBILE_PUSH_TRANSPORTS)[number];

export const MOBILE_PUSH_EVENTS = [
  "draft.prepared",
  "approval.requested",
  "draft.expiring",
  "mail.received",
] as const;
export type MobilePushEventName = (typeof MOBILE_PUSH_EVENTS)[number];
export type MobilePushDeliverEventName = MobilePushEventName | "push.test";

export const MAX_ZERO_BODY_PUSH_BYTES = 512;

export type QuietHoursConfig = {
  enabled: boolean;
  startHour: number;
  endHour: number;
  allowApprovals: boolean;
  timezoneOffsetMinutes?: number;
};

export type MobilePushSubscription = {
  id: string;
  userId: string;
  sessionTokenHash: string;
  transport: MobilePushTransport;
  endpointOrToken: string;
  events: MobilePushEventName[];
  quietHours: QuietHoursConfig | null;
  updatedAt: string;
  lastError: string | null;
};

export type MobilePushSubscriptionView = {
  id: string;
  transport: MobilePushTransport;
  events: MobilePushEventName[];
  quietHours: QuietHoursConfig | null;
  updatedAt: string;
  lastError: string | null;
};

export type UpsertMobilePushInput = {
  userId: string;
  sessionTokenHash: string;
  transport: MobilePushTransport;
  endpointOrToken: string;
  events: MobilePushEventName[];
  quietHours?: QuietHoursConfig | null;
  now?: Date;
};

export type ZeroBodyPushPayloadInput = {
  instanceId: string;
  event: MobilePushDeliverEventName;
  resourceId: string;
  expiresAt?: string;
  badge?: number;
};

export type MobilePushDeliverOptions = {
  fetchImpl?: typeof fetch;
  lookup?: DnsLookupFn;
  allowPrivate?: boolean;
  timeoutMs?: number;
  relayUrl?: string;
  now?: () => Date;
};

export type MobilePushDeliveryResult = {
  ok: boolean;
  skipped: boolean;
  deleted: boolean;
  httpStatus: number | null;
  errorCode: string | null;
};

type SubscriptionRow = {
  id: string;
  user_id: string;
  session_token_hash: string;
  transport: string;
  endpoint_or_token_cipher: string;
  events: string;
  quiet_hours: string | null;
  updated_at: string;
  last_error: string | null;
};

export function isMobilePushTransport(value: unknown): value is MobilePushTransport {
  return typeof value === "string" && (MOBILE_PUSH_TRANSPORTS as readonly string[]).includes(value);
}

export function isMobilePushEventName(value: unknown): value is MobilePushEventName {
  return typeof value === "string" && (MOBILE_PUSH_EVENTS as readonly string[]).includes(value);
}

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

function parseEventsJson(raw: string): MobilePushEventName[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const unique: MobilePushEventName[] = [];
    for (const item of parsed) {
      if (isMobilePushEventName(item) && !unique.includes(item)) {
        unique.push(item);
      }
    }
    return unique;
  } catch {
    return [];
  }
}

export function parseQuietHours(
  raw: unknown,
): { ok: true; value: QuietHoursConfig | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "quietHours 格式无效" };
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.enabled !== "boolean") {
    return { ok: false, message: "quietHours.enabled 必须是布尔值" };
  }
  const startHour = Number(record.startHour);
  const endHour = Number(record.endHour);
  if (
    !Number.isInteger(startHour) ||
    startHour < 0 ||
    startHour > 23 ||
    !Number.isInteger(endHour) ||
    endHour < 0 ||
    endHour > 23
  ) {
    return { ok: false, message: "quietHours 小时必须在 0 到 23 之间" };
  }
  let allowApprovals = true;
  if (record.allowApprovals !== undefined) {
    if (typeof record.allowApprovals !== "boolean") {
      return { ok: false, message: "quietHours.allowApprovals 必须是布尔值" };
    }
    allowApprovals = record.allowApprovals;
  }
  let timezoneOffsetMinutes: number | undefined;
  if (record.timezoneOffsetMinutes !== undefined && record.timezoneOffsetMinutes !== null) {
    const offset = Number(record.timezoneOffsetMinutes);
    if (!Number.isInteger(offset) || offset < -720 || offset > 840) {
      return { ok: false, message: "quietHours.timezoneOffsetMinutes 无效" };
    }
    timezoneOffsetMinutes = offset;
  }
  return {
    ok: true,
    value: {
      enabled: record.enabled,
      startHour,
      endHour,
      allowApprovals,
      ...(timezoneOffsetMinutes !== undefined ? { timezoneOffsetMinutes } : {}),
    },
  };
}

function parseQuietHoursJson(raw: string | null): QuietHoursConfig | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const checked = parseQuietHours(parsed);
    return checked.ok ? checked.value : null;
  } catch {
    return null;
  }
}

export function isInQuietHours(quietHours: QuietHoursConfig | null, now: Date): boolean {
  if (!quietHours || !quietHours.enabled) return false;
  const shifted =
    typeof quietHours.timezoneOffsetMinutes === "number"
      ? new Date(now.getTime() + quietHours.timezoneOffsetMinutes * 60_000)
      : now;
  const hour = shifted.getUTCHours();
  const { startHour, endHour } = quietHours;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  if (startHour > endHour) return hour >= startHour || hour < endHour;
  return false;
}

export function presentMobilePushSubscription(
  sub: MobilePushSubscription,
): MobilePushSubscriptionView {
  return {
    id: sub.id,
    transport: sub.transport,
    events: sub.events,
    quietHours: sub.quietHours,
    updatedAt: sub.updatedAt,
    lastError: sub.lastError,
  };
}

/**
 * Builds a strict zero-body push notification payload capped at 512 bytes.
 * Never includes subjects, message bodies, addresses, or credentials.
 */
export function buildZeroBodyPushPayload(input: ZeroBodyPushPayloadInput): string {
  const payload: {
    v: 1;
    instanceId: string;
    event: MobilePushDeliverEventName;
    resourceId: string;
    expiresAt?: string;
    badge?: number;
  } = {
    v: 1,
    instanceId: String(input.instanceId).slice(0, 128),
    event: input.event,
    resourceId: String(input.resourceId).slice(0, 200),
  };
  if (typeof input.expiresAt === "string" && input.expiresAt.trim()) {
    payload.expiresAt = input.expiresAt.trim().slice(0, 64);
  }
  if (typeof input.badge === "number" && Number.isInteger(input.badge) && input.badge >= 0) {
    payload.badge = input.badge;
  }
  let serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > MAX_ZERO_BODY_PUSH_BYTES) {
    let maxRes = payload.resourceId.length;
    while (Buffer.byteLength(serialized, "utf8") > MAX_ZERO_BODY_PUSH_BYTES && maxRes > 0) {
      maxRes = Math.max(0, maxRes - 16);
      payload.resourceId = payload.resourceId.slice(0, maxRes);
      serialized = JSON.stringify(payload);
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_ZERO_BODY_PUSH_BYTES) {
      payload.instanceId = payload.instanceId.slice(0, 64);
      serialized = JSON.stringify(payload);
    }
  }
  return serialized;
}

export class MobilePushStore {
  private constructor(
    private readonly db: Database,
    private readonly key: Buffer,
  ) {}

  static async open(path: string, key: Buffer): Promise<MobilePushStore> {
    if (key.length !== 32) {
      throw new Error("NX_INBOX_CREDENTIALS_KEY must encode exactly 32 bytes");
    }
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    const imported = await import("better-sqlite3");
    const db = new imported.default(path);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 5000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS mobile_push_subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        session_token_hash TEXT NOT NULL UNIQUE,
        transport TEXT NOT NULL,
        endpoint_or_token_cipher TEXT NOT NULL,
        events TEXT NOT NULL,
        quiet_hours TEXT,
        updated_at TEXT NOT NULL,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_mobile_push_user
        ON mobile_push_subscriptions (user_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS mobile_push_instance (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        instance_id TEXT NOT NULL
      );
    `);
    hardenDbFilePermissions(path);
    return new MobilePushStore(db, key);
  }

  getOrCreateInstanceId(): string {
    const fromEnv = (process.env.NX_INBOX_INSTANCE_ID ?? "").trim();
    if (fromEnv) return fromEnv;
    const existing = this.db
      .prepare("SELECT instance_id FROM mobile_push_instance WHERE id = 1")
      .get() as { instance_id: string } | undefined;
    if (existing?.instance_id) return existing.instance_id;
    const generated = `inst_${randomUUID()}`;
    this.db
      .prepare("INSERT OR IGNORE INTO mobile_push_instance (id, instance_id) VALUES (1, ?)")
      .run(generated);
    const row = this.db
      .prepare("SELECT instance_id FROM mobile_push_instance WHERE id = 1")
      .get() as { instance_id: string };
    return row.instance_id;
  }

  upsert(params: UpsertMobilePushInput): MobilePushSubscription {
    const id = `push_${randomUUID()}`;
    const events = [...new Set(params.events.filter(isMobilePushEventName))];
    const quietHoursJson = params.quietHours ? JSON.stringify(params.quietHours) : null;
    const updatedAt = (params.now ?? new Date()).toISOString();
    const cipher = encrypt(this.key, params.endpointOrToken);
    this.db
      .prepare(
        `INSERT INTO mobile_push_subscriptions
          (id, user_id, session_token_hash, transport, endpoint_or_token_cipher, events, quiet_hours, updated_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(session_token_hash) DO UPDATE SET
           user_id = excluded.user_id,
           transport = excluded.transport,
           endpoint_or_token_cipher = excluded.endpoint_or_token_cipher,
           events = excluded.events,
           quiet_hours = excluded.quiet_hours,
           updated_at = excluded.updated_at,
           last_error = NULL`,
      )
      .run(
        id,
        params.userId,
        params.sessionTokenHash,
        params.transport,
        cipher,
        JSON.stringify(events),
        quietHoursJson,
        updatedAt,
      );
    return this.getBySessionHash(params.sessionTokenHash)!;
  }

  getBySessionHash(sessionTokenHash: string): MobilePushSubscription | null {
    const row = this.db
      .prepare("SELECT * FROM mobile_push_subscriptions WHERE session_token_hash = ?")
      .get(sessionTokenHash) as SubscriptionRow | undefined;
    return row ? this.presentRow(row) : null;
  }

  getById(id: string): MobilePushSubscription | null {
    const row = this.db
      .prepare("SELECT * FROM mobile_push_subscriptions WHERE id = ?")
      .get(id) as SubscriptionRow | undefined;
    return row ? this.presentRow(row) : null;
  }

  deleteBySessionHash(sessionTokenHash: string): boolean {
    return (
      this.db
        .prepare("DELETE FROM mobile_push_subscriptions WHERE session_token_hash = ?")
        .run(sessionTokenHash).changes > 0
    );
  }

  deleteByUser(userId: string): number {
    return this.db
      .prepare("DELETE FROM mobile_push_subscriptions WHERE user_id = ?")
      .run(userId).changes;
  }

  deleteById(id: string): boolean {
    return (
      this.db
        .prepare("DELETE FROM mobile_push_subscriptions WHERE id = ?")
        .run(id).changes > 0
    );
  }

  rotateSessionHash(oldHash: string, newHash: string): boolean {
    if (!oldHash || !newHash || oldHash === newHash) return false;
    return (
      this.db
        .prepare("UPDATE mobile_push_subscriptions SET session_token_hash = ? WHERE session_token_hash = ?")
        .run(newHash, oldHash).changes > 0
    );
  }

  listByUser(userId: string): MobilePushSubscription[] {
    const rows = this.db
      .prepare("SELECT * FROM mobile_push_subscriptions WHERE user_id = ? ORDER BY updated_at DESC")
      .all(userId) as SubscriptionRow[];
    return rows.flatMap((row) => {
      const sub = this.presentRow(row);
      return sub ? [sub] : [];
    });
  }

  listUsersWithEvent(event: MobilePushEventName): string[] {
    const rows = this.db
      .prepare("SELECT user_id, events FROM mobile_push_subscriptions")
      .all() as Array<{ user_id: string; events: string }>;
    const users = new Set<string>();
    for (const row of rows) {
      if (parseEventsJson(row.events).includes(event)) {
        users.add(row.user_id);
      }
    }
    return [...users];
  }

  listSubscriptionsForUserEvent(userId: string, event: MobilePushEventName): MobilePushSubscription[] {
    return this.listByUser(userId).filter((sub) => sub.events.includes(event));
  }

  recordError(id: string, code: string | null): void {
    this.db
      .prepare("UPDATE mobile_push_subscriptions SET last_error = ? WHERE id = ?")
      .run(code, id);
  }

  close(): void {
    this.db.close();
  }

  private presentRow(row: SubscriptionRow): MobilePushSubscription | null {
    if (!isMobilePushTransport(row.transport)) return null;
    try {
      return {
        id: row.id,
        userId: row.user_id,
        sessionTokenHash: row.session_token_hash,
        transport: row.transport,
        endpointOrToken: decrypt(this.key, row.endpoint_or_token_cipher),
        events: parseEventsJson(row.events),
        quietHours: parseQuietHoursJson(row.quiet_hours),
        updatedAt: row.updated_at,
        lastError: row.last_error,
      };
    } catch {
      return null;
    }
  }
}

async function validateRelayUrl(
  rawUrl: string,
  options: MobilePushDeliverOptions,
): Promise<ResolvedWebhookUrl | null> {
  if (options.allowPrivate) {
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) {
      throw new WebhookUrlError("invalid_url", "推送中继地址格式无效");
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new WebhookUrlError("invalid_url", "推送中继地址格式无效");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new WebhookUrlError("invalid_url", "推送中继地址必须使用 http:// 或 https://");
    }
    if (parsed.username || parsed.password) {
      throw new WebhookUrlError("invalid_url", "推送中继地址不允许内嵌账号密码");
    }
    return null;
  }
  return resolveSafeWebhookUrl(rawUrl, { lookup: options.lookup });
}

export class MobilePushDispatcher {
  private readonly store: MobilePushStore;
  private readonly now: () => Date;
  private readonly deliverOptions: MobilePushDeliverOptions;
  private readonly explicitInstanceId?: string;
  private readonly maxConcurrent: number;
  private activeDeliveries = 0;
  private readonly slotWaiters: Array<() => void> = [];

  constructor(options: {
    store: MobilePushStore;
    instanceId?: string;
    now?: () => Date;
    deliverOptions?: MobilePushDeliverOptions;
    maxConcurrent?: number;
  }) {
    this.store = options.store;
    this.explicitInstanceId = options.instanceId;
    this.now = options.now ?? options.deliverOptions?.now ?? (() => new Date());
    this.deliverOptions = options.deliverOptions ?? {};
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 16);
  }

  private async withSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.activeDeliveries >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.slotWaiters.push(resolve);
      });
    }
    this.activeDeliveries += 1;
    try {
      return await task();
    } finally {
      this.activeDeliveries -= 1;
      const next = this.slotWaiters.shift();
      next?.();
    }
  }

  private instanceId(): string {
    return (
      this.explicitInstanceId ??
      ((process.env.NX_INBOX_INSTANCE_ID ?? "").trim() || this.store.getOrCreateInstanceId())
    );
  }

  async deliverToSubscription(
    sub: MobilePushSubscription,
    event: MobilePushDeliverEventName,
    payload: { resourceId: string; expiresAt?: string; badge?: number },
  ): Promise<MobilePushDeliveryResult> {
    return this.withSlot(() => this.deliverNow(sub, event, payload));
  }

  private async deliverNow(
    sub: MobilePushSubscription,
    event: MobilePushDeliverEventName,
    payload: { resourceId: string; expiresAt?: string; badge?: number },
  ): Promise<MobilePushDeliveryResult> {
    const customFetch = this.deliverOptions.fetchImpl;
    const timeoutMs = this.deliverOptions.timeoutMs ?? 8000;
    let targetUrl: string;
    let resolved: ResolvedWebhookUrl | null = null;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };

    if (sub.transport === "unifiedpush") {
      try {
        resolved = await resolveSafeWebhookUrl(sub.endpointOrToken, { lookup: this.deliverOptions.lookup });
      } catch (error) {
        const code = error instanceof WebhookUrlError ? error.code : "invalid_url";
        this.store.recordError(sub.id, code);
        return { ok: false, skipped: false, deleted: false, httpStatus: null, errorCode: code };
      }
      targetUrl = sub.endpointOrToken;
      headers.ttl = "86400";
      if (event === "approval.requested") {
        headers.urgency = "high";
      }
    } else {
      const relayUrl = (
        this.deliverOptions.relayUrl ??
        process.env.NX_INBOX_PUSH_RELAY_URL ??
        ""
      ).trim();
      if (!relayUrl) {
        return {
          ok: false,
          skipped: true,
          deleted: false,
          httpStatus: null,
          errorCode: "relay_not_configured",
        };
      }
      try {
        resolved = await validateRelayUrl(relayUrl, this.deliverOptions);
      } catch (error) {
        const code = error instanceof WebhookUrlError ? error.code : "invalid_url";
        this.store.recordError(sub.id, code);
        return { ok: false, skipped: false, deleted: false, httpStatus: null, errorCode: code };
      }
      targetUrl = relayUrl;
      headers["x-nx-push-transport"] = sub.transport;
      headers["x-nx-push-token"] = sub.endpointOrToken;
      headers["x-nx-push-event"] = event;
    }

    const body = buildZeroBodyPushPayload({
      instanceId: this.instanceId(),
      event,
      resourceId: payload.resourceId,
      expiresAt: payload.expiresAt,
      badge: payload.badge,
    });

    try {
      const response =
        !customFetch && resolved
          ? await postPinnedWebhook(resolved.url, resolved.addresses, headers, body, timeoutMs)
          : await (customFetch ?? fetch)(targetUrl, {
              method: "POST",
              redirect: "manual",
              headers,
              body,
              signal: AbortSignal.timeout(timeoutMs),
            });
      if (response.status === 410) {
        this.store.deleteById(sub.id);
        return {
          ok: false,
          skipped: false,
          deleted: true,
          httpStatus: 410,
          errorCode: "http_410",
        };
      }
      if (response.status >= 200 && response.status < 300) {
        if (sub.lastError !== null) {
          this.store.recordError(sub.id, null);
        }
        return {
          ok: true,
          skipped: false,
          deleted: false,
          httpStatus: response.status,
          errorCode: null,
        };
      }
      if (response.status >= 300 && response.status < 400) {
        this.store.recordError(sub.id, "redirect_blocked");
        return {
          ok: false,
          skipped: false,
          deleted: false,
          httpStatus: response.status,
          errorCode: "redirect_blocked",
        };
      }
      const code = `http_${response.status}`;
      this.store.recordError(sub.id, code);
      return {
        ok: false,
        skipped: false,
        deleted: false,
        httpStatus: response.status,
        errorCode: code,
      };
    } catch (error) {
      const code =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
          ? "timeout"
          : "network_error";
      this.store.recordError(sub.id, code);
      return {
        ok: false,
        skipped: false,
        deleted: false,
        httpStatus: null,
        errorCode: code,
      };
    }
  }

  private eligibleSubscriptionsForUser(
    userId: string,
    event: MobilePushEventName,
    now: Date,
  ): MobilePushSubscription[] {
    const subs = this.store.listSubscriptionsForUserEvent(userId, event);
    if (!subs.length) return [];
    return subs.filter((sub) => {
      if (!isInQuietHours(sub.quietHours, now)) return true;
      return event === "approval.requested" && sub.quietHours?.allowApprovals === true;
    });
  }

  async dispatchToUser(
    userId: string,
    event: MobilePushEventName,
    payload: { resourceId: string; expiresAt?: string; badge?: number },
  ): Promise<MobilePushDeliveryResult[]> {
    const eligible = this.eligibleSubscriptionsForUser(userId, event, this.now());
    if (!eligible.length) return [];
    return Promise.all(eligible.map((sub) => this.deliverToSubscription(sub, event, payload)));
  }

  async dispatchToUsers(
    userIds: Iterable<string>,
    event: MobilePushEventName,
    payload: { resourceId: string; expiresAt?: string; badge?: number },
  ): Promise<MobilePushDeliveryResult[]> {
    const unique = [...new Set([...userIds].filter(Boolean))];
    if (!unique.length) return [];
    const now = this.now();
    const allEligible: MobilePushSubscription[] = [];
    for (const userId of unique) {
      allEligible.push(...this.eligibleSubscriptionsForUser(userId, event, now));
    }
    if (!allEligible.length) return [];
    return Promise.all(allEligible.map((sub) => this.deliverToSubscription(sub, event, payload)));
  }

  async sendTestPush(sub: MobilePushSubscription): Promise<MobilePushDeliveryResult> {
    return this.deliverToSubscription(sub, "push.test", { resourceId: sub.id });
  }
}
