import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "better-sqlite3";
import { ImapSmtpProvider, ProviderRegistry, type ImapConfig, type Mailbox, type Provider } from "./providers.js";
import {
  GRAPH_OAUTH_SCOPE,
  GraphProvider,
  OAuthStateStore,
  graphEndpoints,
} from "./graph-provider.js";
import {
  GMAIL_OAUTH_SCOPE,
  GmailApiProvider,
  gmailEndpoints,
  googleOAuthConfig,
  googleOAuthMissing,
} from "./gmail-provider.js";
import type { WatchableConnection } from "./mail-watcher.js";
import type { WebhookTarget } from "./webhook-store.js";
import { deliverSystemMail, readSystemSmtpConfig } from "./system-mail.js";
import {
  DEFAULT_MAX_JSON_BYTES,
  MailHostError,
  PayloadTooLargeError,
  assertSafeMailHost,
  authRateLimiter,
  clientIp,
  codeAttemptTracker,
  hardenDbFilePermissions,
  isCrossSiteMutation,
  isProxyTrusted,
  readJsonBody,
} from "./security.js";
import {
  isMailboxLevel,
  isMemberRole,
  isTokenProfile,
  levelAllows,
  parseEmailList,
  profileNeedsLevel,
  scopesForProfile,
  type AllowlistPolicy,
  type MailboxLevel,
  type MemberRole,
  type TokenProfile,
} from "./access-policy.js";
import type { MobilePlatform, MobileSessionInfo, SessionPlatform } from "./contract/index.js";
import { type MailboxSignature, validateSignatureInput } from "./signature.js";

const scrypt = promisify(scryptCallback);
const cookieName = "nx_inbox_session";
let db: Database | undefined;

function authDbPath(): string {
  return process.env.NX_INBOX_AUTH_PATH ?? "/var/lib/nx-inbox/accounts.sqlite";
}

function isSignupOpen(): boolean {
  return process.env.NX_INBOX_OPEN_REGISTRATION === "true";
}

function isTestSignupMode(): boolean {
  return process.env.NX_INBOX_SIGNUP_MODE === "test";
}

function isEmailVerificationRequired(): boolean {
  return process.env.NX_INBOX_REQUIRE_EMAIL_VERIFICATION === "true";
}

function readCredentialsKey(): Buffer {
  const encoded = process.env.NX_INBOX_CREDENTIALS_KEY ?? "";
  return /^[a-f0-9]{64}$/i.test(encoded)
    ? Buffer.from(encoded, "hex")
    : Buffer.from(encoded, "base64");
}

export async function initializeAccounts(): Promise<void> {
  if (!isSignupOpen() && !process.env.NX_INBOX_AUTH_PATH) return;
  const key = readCredentialsKey();
  if (key.length !== 32 && process.env.NX_INBOX_CREDENTIALS_KEY) {
    throw new Error("NX_INBOX_CREDENTIALS_KEY must encode exactly 32 bytes");
  }
  const imported = await import("better-sqlite3");
  const currentDbPath = authDbPath();
  mkdirSync(dirname(currentDbPath), { recursive: true });
  db?.close();
  db = new imported.default(currentDbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, later_connect INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL DEFAULT 'member', mcp_direct_send INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS one_time_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS user_mailboxes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, address TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL, secret TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS user_api_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, secret TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS user_oauth_connections (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, provider TEXT NOT NULL, address TEXT NOT NULL, refresh_token_cipher TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(user_id, provider, address));
  `);
  migrateMailboxColumns();
  migrateOauthColumns();
  migrateAccessPolicy();
  migrateSessionColumns();
  oauthStateStore.attachDatabase(db);
  hardenDbFilePermissions(currentDbPath);
}

function migrateMailboxColumns(): void {
  if (!db) return;
  const existing = new Set(
    (db.prepare("PRAGMA table_info(user_mailboxes)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  const additions: Array<[string, string]> = [
    ["enabled", "ALTER TABLE user_mailboxes ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1"],
    ["status", "ALTER TABLE user_mailboxes ADD COLUMN status TEXT NOT NULL DEFAULT 'connected'"],
    ["last_error", "ALTER TABLE user_mailboxes ADD COLUMN last_error TEXT"],
    ["last_checked_at", "ALTER TABLE user_mailboxes ADD COLUMN last_checked_at TEXT"],
    ["smtp_host", "ALTER TABLE user_mailboxes ADD COLUMN smtp_host TEXT"],
    ["smtp_port", "ALTER TABLE user_mailboxes ADD COLUMN smtp_port INTEGER"],
    ["smtp_username", "ALTER TABLE user_mailboxes ADD COLUMN smtp_username TEXT"],
  ];
  for (const [column, ddl] of additions) {
    if (!existing.has(column)) db.exec(ddl);
  }
}

function migrateOauthColumns(): void {
  if (!db) return;
  const existing = new Set(
    (db.prepare("PRAGMA table_info(user_oauth_connections)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!existing.has("tenant")) {
    db.exec("ALTER TABLE user_oauth_connections ADD COLUMN tenant TEXT NOT NULL DEFAULT 'organizations'");
  }
}

function migrateAccessPolicy(): void {
  if (!db) return;
  const userColumns = new Set(
    (db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!userColumns.has("role")) {
    db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'");
    db.exec("UPDATE users SET role = 'admin'");
  }
  if (!userColumns.has("mcp_direct_send")) {
    db.exec("ALTER TABLE users ADD COLUMN mcp_direct_send INTEGER NOT NULL DEFAULT 0");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      profile TEXT NOT NULL,
      mailbox_ids TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS mailbox_grants (
      user_id TEXT NOT NULL,
      mailbox_id TEXT NOT NULL,
      level TEXT NOT NULL,
      PRIMARY KEY (user_id, mailbox_id)
    );
    CREATE TABLE IF NOT EXISTS instance_policy (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      dry_run INTEGER
    );
    CREATE TABLE IF NOT EXISTS allowlist_entries (
      mailbox_id TEXT NOT NULL,
      address TEXT NOT NULL,
      PRIMARY KEY (mailbox_id, address)
    );
    CREATE TABLE IF NOT EXISTS allowlist_scopes (
      mailbox_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mailbox_quotas (
      mailbox_id TEXT PRIMARY KEY,
      hourly_limit INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mailbox_signatures (
      connection_id TEXT PRIMARY KEY,
      signature TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
  `);
}

function migrateSessionColumns(): void {
  if (!db) return;
  const existing = new Set(
    (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  const additions: Array<[string, string]> = [
    ["client_type", "ALTER TABLE sessions ADD COLUMN client_type TEXT NOT NULL DEFAULT 'web'"],
    ["session_id", "ALTER TABLE sessions ADD COLUMN session_id TEXT"],
    ["device_name", "ALTER TABLE sessions ADD COLUMN device_name TEXT"],
    ["platform", "ALTER TABLE sessions ADD COLUMN platform TEXT NOT NULL DEFAULT 'web'"],
    ["created_at", "ALTER TABLE sessions ADD COLUMN created_at TEXT"],
    ["last_seen_at", "ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER"],
    ["grace_token_hash", "ALTER TABLE sessions ADD COLUMN grace_token_hash TEXT"],
    ["grace_expires_at", "ALTER TABLE sessions ADD COLUMN grace_expires_at INTEGER"],
  ];
  for (const [column, ddl] of additions) {
    if (!existing.has(column)) db.exec(ddl);
  }
  const missingIds = db
    .prepare("SELECT token_hash FROM sessions WHERE session_id IS NULL OR session_id = ''")
    .all() as Array<{ token_hash: string }>;
  if (missingIds.length > 0) {
    const update = db.prepare("UPDATE sessions SET session_id=? WHERE token_hash=?");
    db.transaction(() => {
      for (const row of missingIds) {
        update.run(`sess_${randomBytes(12).toString("hex")}`, row.token_hash);
      }
    })();
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_grace_token_hash ON sessions(grace_token_hash);
  `);
}

export type OAuthHandoffEntry = {
  userId: string;
  provider: "microsoft" | "google";
  tenant: string;
  authCode: string;
  codeChallenge: string;
  expiresAt: number;
};

export class OAuthHandoffStore {
  private readonly entries = new Map<string, OAuthHandoffEntry>();

  constructor(
    private readonly ttlMs = 60 * 1000,
    public now: () => number = () => Date.now(),
  ) {}

  issue(input: Omit<OAuthHandoffEntry, "expiresAt">): string {
    const nowMs = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) this.entries.delete(key);
    }
    const code = randomBytes(32).toString("base64url");
    this.entries.set(hash(code), {
      ...input,
      expiresAt: nowMs + this.ttlMs,
    });
    return code;
  }

  take(handoffCode: string): OAuthHandoffEntry | null {
    if (!handoffCode) return null;
    const key = hash(handoffCode);
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) return null;
    return entry;
  }
}

export const oauthHandoffStore = new OAuthHandoffStore();

export type SessionRevokedEvent = {
  userId: string;
  sessionId?: string;
  tokenHash?: string;
  all?: boolean;
};
type SessionRevokedListener = (event: SessionRevokedEvent) => void;
const sessionRevokedListeners = new Set<SessionRevokedListener>();

export function registerSessionRevokedListener(listener: SessionRevokedListener): () => void {
  sessionRevokedListeners.add(listener);
  return () => {
    sessionRevokedListeners.delete(listener);
  };
}

function emitSessionRevoked(event: SessionRevokedEvent): void {
  for (const listener of sessionRevokedListeners) {
    try {
      listener(event);
    } catch {
    }
  }
}

export type SessionRotatedEvent = {
  userId: string;
  sessionId: string;
  oldTokenHash: string;
  newTokenHash: string;
};
type SessionRotatedListener = (event: SessionRotatedEvent) => void;
const sessionRotatedListeners = new Set<SessionRotatedListener>();

export function registerSessionRotatedListener(listener: SessionRotatedListener): () => void {
  sessionRotatedListeners.add(listener);
  return () => {
    sessionRotatedListeners.delete(listener);
  };
}

function emitSessionRotated(event: SessionRotatedEvent): void {
  for (const listener of sessionRotatedListeners) {
    try {
      listener(event);
    } catch {
    }
  }
}

export const oauthStateStore = new OAuthStateStore();

export type MailboxChangeEvent = {
  userId: string;
  connectionId: string;
  action: "connected" | "updated" | "enabled" | "disabled" | "deleted";
  status?: string;
};
type MailboxChangeListener = (event: MailboxChangeEvent) => void;
const mailboxChangeListeners = new Set<MailboxChangeListener>();

export function registerMailboxChangeListener(listener: MailboxChangeListener): () => void {
  mailboxChangeListeners.add(listener);
  return () => {
    mailboxChangeListeners.delete(listener);
  };
}

function emitMailboxChange(event: MailboxChangeEvent): void {
  for (const listener of mailboxChangeListeners) {
    try {
      listener(event);
    } catch {
    }
  }
}

export type MailboxGrantChangeEvent = {
  userId: string;
  mailboxId: string;
  level: MailboxLevel;
};
type MailboxGrantChangeListener = (event: MailboxGrantChangeEvent) => void;
const mailboxGrantChangedListeners = new Set<MailboxGrantChangeListener>();

export function registerMailboxGrantChangedListener(listener: MailboxGrantChangeListener): () => void {
  mailboxGrantChangedListeners.add(listener);
  return () => {
    mailboxGrantChangedListeners.delete(listener);
  };
}

function emitMailboxGrantChanged(event: MailboxGrantChangeEvent): void {
  for (const listener of mailboxGrantChangedListeners) {
    try {
      listener(event);
    } catch {
    }
  }
}

type GraphOAuthConfig = { clientId: string; clientSecret: string; tenant: string; redirectUri: string };

function graphOAuthConfig(): GraphOAuthConfig | null {
  const clientId = process.env.MS_CLIENT_ID ?? "";
  const clientSecret = process.env.MS_CLIENT_SECRET ?? "";
  const redirectUri = process.env.MS_REDIRECT_URI ?? "";
  const tenant = (process.env.MS_TENANT ?? "").trim() || "organizations";
  if (!clientId || !clientSecret || !redirectUri) return null;
  return { clientId, clientSecret, tenant, redirectUri };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function parseCookies(req: IncomingMessage): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const item of (req.headers.cookie ?? "").split(";")) {
    const [key, ...value] = item.trim().split("=");
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(value.join("="));
    } catch {
    }
  }
  return cookies;
}
const MOBILE_SESSION_TTL_MS = 30 * 86400000;
const MOBILE_GRACE_MS = 120_000;
const MOBILE_LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;
const MOBILE_PAIR_TTL_MS = 3 * 60 * 1000;
const MOBILE_PLATFORMS = new Set<MobilePlatform>(["ios", "android", "other"]);
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

export type SessionUser = {
  id: string;
  email: string;
  verified: boolean;
  laterConnect: boolean;
  role: MemberRole;
};

export type SessionContext = {
  user: SessionUser;
  clientType: "web" | "mobile";
  sessionId: string;
  tokenHash: string;
};

function hasBearerAuth(req: IncomingMessage): boolean {
  const value = req.headers.authorization;
  return typeof value === "string" && /^bearer\s+/i.test(value.trim());
}

export function currentSessionContext(req: IncomingMessage): SessionContext | null {
  if (!db) return null;
  const now = Date.now();
  const cookieToken = parseCookies(req)[cookieName];
  if (cookieToken) {
    const row = db.prepare(
      `SELECT u.id, u.email, u.verified, u.later_connect AS laterConnect, u.role AS role,
              s.session_id AS sessionId, s.token_hash AS tokenHash
       FROM sessions s
       JOIN users u ON u.id=s.user_id
       WHERE s.token_hash=? AND s.client_type='web' AND s.expires_at>?`,
    ).get(hash(cookieToken), now) as
      | { id: string; email: string; verified: number; laterConnect: number; role: string; sessionId: string | null; tokenHash: string }
      | undefined;
    if (!row) return null;
    let sessionId = row.sessionId ?? "";
    if (!sessionId) {
      sessionId = `sess_${randomBytes(12).toString("hex")}`;
      db.prepare("UPDATE sessions SET session_id=? WHERE token_hash=?").run(sessionId, row.tokenHash);
    }
    return {
      user: {
        id: row.id,
        email: row.email,
        verified: !!row.verified,
        laterConnect: !!row.laterConnect,
        role: isMemberRole(row.role) ? row.role : "member",
      },
      clientType: "web",
      sessionId,
      tokenHash: row.tokenHash,
    };
  }
  // Fail-closed for mobile X-Nx-Session when Authorization: Bearer is also sent.
  // (Web cookie precedence over a pasted Bearer header is tested in server.http.test.ts and gmail-provider.test.ts.)
  if (hasBearerAuth(req)) return null;
  const rawMobile = req.headers["x-nx-session"];
  if (typeof rawMobile !== "string") return null;
  const mobileToken = rawMobile.trim();
  if (!mobileToken.startsWith("nxs_")) return null;
  const digest = hash(mobileToken);
  const row = db.prepare(
    `SELECT u.id, u.email, u.verified, u.later_connect AS laterConnect, u.role AS role,
            s.session_id AS sessionId, s.token_hash AS tokenHash, s.last_seen_at AS lastSeenAt
     FROM sessions s
     JOIN users u ON u.id=s.user_id
     WHERE s.client_type='mobile'
       AND ((s.token_hash=? AND s.expires_at>?) OR (s.grace_token_hash=? AND s.grace_expires_at>?))`,
  ).get(digest, now, digest, now) as
    | { id: string; email: string; verified: number; laterConnect: number; role: string; sessionId: string | null; tokenHash: string; lastSeenAt: number | null }
    | undefined;
  if (!row) return null;
  if (row.lastSeenAt === null || now - row.lastSeenAt >= MOBILE_LAST_SEEN_THROTTLE_MS) {
    db.prepare("UPDATE sessions SET last_seen_at=? WHERE token_hash=?").run(now, row.tokenHash);
  }
  let sessionId = row.sessionId ?? "";
  if (!sessionId) {
    sessionId = `sess_${randomBytes(12).toString("hex")}`;
    db.prepare("UPDATE sessions SET session_id=? WHERE token_hash=?").run(sessionId, row.tokenHash);
  }
  return {
    user: {
      id: row.id,
      email: row.email,
      verified: !!row.verified,
      laterConnect: !!row.laterConnect,
      role: isMemberRole(row.role) ? row.role : "member",
    },
    clientType: "mobile",
    sessionId,
    tokenHash: row.tokenHash,
  };
}

function currentUser(req: IncomingMessage): SessionUser | null {
  return currentSessionContext(req)?.user ?? null;
}

function sessionCookieAttributes(maxAge: string): string {
  const secure = (process.env.NX_INBOX_COOKIE_SECURE ?? "").trim().toLowerCase() === "true";
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}
function setSession(res: ServerResponse, userId: string): void {
  const token = randomBytes(32).toString("base64url");
  const sessionId = `sess_${randomBytes(12).toString("hex")}`;
  const nowMs = Date.now();
  db!.prepare(
    "INSERT INTO sessions (token_hash,user_id,expires_at,client_type,session_id,platform,created_at,last_seen_at) VALUES (?,?,?,'web',?,'web',?,?)",
  ).run(hash(token), userId, nowMs + MOBILE_SESSION_TTL_MS, sessionId, new Date(nowMs).toISOString(), nowMs);
  res.setHeader("set-cookie", `${cookieName}=${token}; ${sessionCookieAttributes("2592000")}`);
}
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  return readJsonBody(req, DEFAULT_MAX_JSON_BYTES);
}
async function passwordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64) as Buffer;
  return `${salt.toString("hex")}:${derived.toString("hex")}`;
}
async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, expected] = stored.split(":");
  if (!salt || !expected) return false;
  const actual = await scrypt(password, Buffer.from(salt, "hex"), 64) as Buffer;
  const target = Buffer.from(expected, "hex");
  return actual.length === target.length && timingSafeEqual(actual, target);
}
function issueToken(userId: string, purpose: string): string {
  const code = String(randomBytes(4).readUInt32BE() % 1000000).padStart(6, "0");
  db!.prepare("INSERT INTO one_time_tokens (token_hash,user_id,purpose,expires_at) VALUES (?,?,?,?)").run(hash(code), userId, purpose, Date.now() + 30 * 60 * 1000);
  return code;
}
const MAILBOX_STATUS_PRECEDENCE = ["error", "needs_reauth", "disabled", "stub", "connected"] as const;

function foldedMailboxStatus(statuses: string[]): string {
  for (const status of MAILBOX_STATUS_PRECEDENCE) {
    if (statuses.includes(status)) return status;
  }
  return "connected";
}

type MailboxRow = {
  id: string;
  address: string;
  host: string;
  port: number;
  username: string;
  secret: string;
  enabled: number;
  status: string;
  last_error: string | null;
  last_checked_at?: string | null;
  smtp_host?: string | null;
  smtp_port?: number | null;
  smtp_username?: string | null;
};

export type MailboxConnectionView = Mailbox & {
  source: "user";
  readOnly: false;
  enabled: boolean;
  lastError: string | null;
  host: string;
  port: number;
  username: string;
  lastCheckedAt: string | null;
  smtpConfigured: boolean;
  smtpHost: string | null;
  smtpPort: number | null;
  smtpUsername: string | null;
  signature: string;
  signatureEnabled: boolean;
};

export type OAuthConnectionView = {
  id: string;
  address: string;
  provider: string;
  status: string;
  enabled: boolean;
  tenant: string;
  lastError: string | null;
  signature: string;
  signatureEnabled: boolean;
};

export type MailboxOpResult<T> =
  | { ok: true; status: number; value: T }
  | { ok: false; status: number; error: string; message: string; details?: Record<string, unknown> };

export type ImapMailboxConnectResult = {
  ok: true;
  mailboxId: string;
  address: string;
  status: "connected" | "error";
  smtpConfigured: boolean;
  message?: string;
};

export type ImapMailboxUpdateResult = {
  ok: true;
  mailboxId: string;
  address: string;
  status: "connected" | "error";
  host: string;
  port: number;
  username: string;
  smtpConfigured: boolean;
  message?: string;
};

export type OAuthProviderName = "google" | "microsoft" | "outlook";

export type OAuthStartResult = {
  ok: true;
  provider: OAuthProviderName;
  authorizeUrl: string;
  tenant?: string;
};

const IMAP_CONNECT_FAILURE_HINT =
  "连接失败：IMAP 连接或认证未通过。QQ 邮箱和 163 邮箱请使用授权码，而不是网页登录密码；端口用 993；用户名填写完整邮箱地址。连接已保存为「连接失败」，可吊销后重新连接";

const IMAP_UPDATE_FAILURE_HINT =
  "连接失败：IMAP 连接或认证未通过。QQ 邮箱和 163 邮箱请使用授权码，而不是网页登录密码；端口用 993；用户名填写完整邮箱地址。连接状态已更新为「连接失败」";

function parseOptionalPort(raw: unknown): number | undefined | "invalid" {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "number" && typeof raw !== "string") return "invalid";
  if (typeof raw === "string" && raw.trim() === "") return "invalid";
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return "invalid";
  return parsed;
}

function mailboxList(userId: string): MailboxConnectionView[] {
  const owned = db!
    .prepare("SELECT id,address,host,port,username,enabled,status,last_error,last_checked_at,smtp_host,smtp_port,smtp_username FROM user_mailboxes WHERE user_id=?")
    .all(userId) as Array<Omit<MailboxRow, "secret">>;
  const byAddress = new Map<string, MailboxConnectionView>();
  for (const mailbox of owned) {
    const displayStatus = mailbox.enabled ? mailbox.status || "connected" : "disabled";
    const existing = byAddress.get(mailbox.address);
    if (!existing) {
      const sig = signatureForConnection(mailbox.id);
      byAddress.set(mailbox.address, {
        id: mailbox.id,
        displayName: mailbox.address,
        address: mailbox.address,
        provider: "imap",
        status: displayStatus,
        source: "user",
        readOnly: false,
        enabled: !!mailbox.enabled,
        lastError: mailbox.last_error,
        host: mailbox.host,
        port: mailbox.port,
        username: mailbox.username,
        lastCheckedAt: mailbox.last_checked_at ?? null,
        smtpConfigured: Boolean(mailbox.smtp_host),
        smtpHost: mailbox.smtp_host ?? null,
        smtpPort: mailbox.smtp_port ?? null,
        smtpUsername: mailbox.smtp_username ?? null,
        signature: sig.text,
        signatureEnabled: sig.enabled,
      } as MailboxConnectionView);
    } else {
      existing.status = foldedMailboxStatus([existing.status, displayStatus]) as typeof existing.status;
      existing.enabled = existing.enabled || !!mailbox.enabled;
      existing.lastError = existing.lastError ?? mailbox.last_error;
      existing.lastCheckedAt = existing.lastCheckedAt ?? mailbox.last_checked_at ?? null;
    }
  }
  return [...byAddress.values()];
}
function encryptSecret(value: string): string {
  const key = readCredentialsKey();
  if (key.length !== 32) throw new Error("Mailbox credentials are unavailable until NX_INBOX_CREDENTIALS_KEY is configured");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decryptSecret(value: string): string {
  const key = readCredentialsKey();
  const packed = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString("utf8");
}

function oauthConnectionList(userId: string): OAuthConnectionView[] {
  if (!db) return [];
  const rows = db.prepare("SELECT id,address,provider,status,enabled,tenant,last_error FROM user_oauth_connections WHERE user_id=? ORDER BY created_at").all(userId) as Array<{ id: string; address: string; provider: string; status: string; enabled: number; tenant: string | null; last_error: string | null }>;
  return rows.map((row) => {
    const sig = signatureForConnection(row.id);
    return {
      id: row.id,
      address: row.address,
      provider: row.provider,
      status: row.enabled ? row.status : "disabled",
      enabled: !!row.enabled,
      tenant: row.tenant || "organizations",
      lastError: row.last_error ?? null,
      signature: sig.text,
      signatureEnabled: sig.enabled,
    };
  });
}

export function oauthProviderStatus() {
  const microsoftMissing = microsoftOAuthMissing();
  const googleMissing = googleOAuthMissing();
  return {
    google: {
      configured: googleMissing.length === 0,
      missing: googleMissing,
      redirectPath: "/api/account/oauth/google/callback",
    },
    microsoft: {
      configured: microsoftMissing.length === 0,
      missing: microsoftMissing,
      tenant: (process.env.MS_TENANT ?? "").trim() || "organizations",
    },
    outlookPersonal: {
      configured: microsoftMissing.length === 0,
      missing: microsoftMissing,
      tenant: "consumers",
    },
  };
}

export function listUserMailboxConnections(userId: string): MailboxOpResult<{
  mailboxes: MailboxConnectionView[];
  oauth: OAuthConnectionView[];
  oauthProviders: ReturnType<typeof oauthProviderStatus>;
}> {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  return {
    ok: true,
    status: 200,
    value: {
      mailboxes: mailboxList(userId),
      oauth: oauthConnectionList(userId),
      oauthProviders: oauthProviderStatus(),
    },
  };
}

export async function connectImapMailbox(
  userId: string,
  input: {
    host?: unknown;
    port?: unknown;
    username?: unknown;
    password?: unknown;
    address?: unknown;
    smtp_host?: unknown;
    smtp_port?: unknown;
    smtp_username?: unknown;
  },
): Promise<MailboxOpResult<ImapMailboxConnectResult>> {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  if (
    (input.address !== undefined && input.address !== null && typeof input.address !== "string") ||
    (input.smtp_host !== undefined && input.smtp_host !== null && typeof input.smtp_host !== "string") ||
    (input.smtp_username !== undefined && input.smtp_username !== null && typeof input.smtp_username !== "string")
  ) {
    return { ok: false, status: 400, error: "invalid_request", message: "请填写有效的连接信息" };
  }
  const host = typeof input.host === "string" ? input.host.trim() : "";
  const username = typeof input.username === "string" ? input.username.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";
  const address = (typeof input.address === "string" ? input.address.trim() : "") || username;
  const parsedPort = parseOptionalPort(input.port);
  if (parsedPort === "invalid") {
    return { ok: false, status: 400, error: "invalid_port", message: "IMAP 端口无效" };
  }
  const port = parsedPort ?? 993;
  const smtpHost = typeof input.smtp_host === "string" ? input.smtp_host.trim() : "";
  const smtpUsername = typeof input.smtp_username === "string" ? input.smtp_username.trim() : "";
  const parsedSmtpPort = parseOptionalPort(input.smtp_port);
  if (parsedSmtpPort === "invalid") {
    return { ok: false, status: 400, error: "invalid_smtp_port", message: "SMTP 端口无效" };
  }
  const smtpPort = smtpHost ? (parsedSmtpPort ?? 465) : undefined;
  if (!host || !username || !password || !address || readCredentialsKey().length !== 32) {
    return { ok: false, status: 400, error: "invalid_request", message: "请填写连接信息并配置服务端凭据加密密钥" };
  }
  try {
    await assertSafeMailHost(host);
    if (smtpHost) await assertSafeMailHost(smtpHost);
  } catch (error) {
    if (error instanceof MailHostError) {
      return { ok: false, status: 400, error: error.code, message: error.message };
    }
    return { ok: false, status: 400, error: "invalid_host", message: "邮件服务器主机名无效" };
  }
  const duplicate = db.prepare("SELECT id FROM user_mailboxes WHERE user_id=? AND address=?").get(userId, address);
  if (duplicate) {
    return { ok: false, status: 409, error: "mailbox_exists", message: "该邮箱地址已连接，请先吊销旧连接再重新连接" };
  }
  let status: "connected" | "error" = "connected";
  let lastError: string | null = null;
  let lastCheckedAt: string | null = null;
  try {
    await new ImapSmtpProvider({ host, user: username, pass: password, port }).listMailboxes();
    lastCheckedAt = new Date().toISOString();
  } catch {
    status = "error";
    lastError = "IMAP connection or authentication failed";
    lastCheckedAt = new Date().toISOString();
  }
  const id = `user-imap-${randomBytes(12).toString("hex")}`;
  db.prepare(
    "INSERT INTO user_mailboxes (id,user_id,address,host,port,username,secret,created_at,enabled,status,last_error,last_checked_at,smtp_host,smtp_port,smtp_username) VALUES (?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)",
  ).run(
    id,
    userId,
    address,
    host,
    port,
    username,
    encryptSecret(password),
    new Date().toISOString(),
    status,
    lastError,
    lastCheckedAt,
    smtpHost || null,
    smtpPort ?? null,
    smtpHost ? (smtpUsername || null) : null,
  );
  emitMailboxChange({ userId, connectionId: id, action: "connected", status });
  return {
    ok: true,
    status: 201,
    value: {
      ok: true,
      mailboxId: id,
      address,
      status,
      smtpConfigured: Boolean(smtpHost),
      ...(status === "error" ? { message: IMAP_CONNECT_FAILURE_HINT } : {}),
    },
  };
}

export async function updateImapMailbox(
  userId: string,
  connectionId: string,
  input: {
    host?: unknown;
    port?: unknown;
    username?: unknown;
    password?: unknown;
    smtp_host?: unknown;
    smtp_port?: unknown;
    smtp_username?: unknown;
  },
): Promise<MailboxOpResult<ImapMailboxUpdateResult>> {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  const id = typeof connectionId === "string" ? connectionId.trim() : "";
  if (!id) return { ok: false, status: 400, error: "invalid_request", message: "请提供有效的 connectionId" };
  const existing = db
    .prepare("SELECT id,address,host,port,username,secret,enabled,status,last_error,smtp_host,smtp_port,smtp_username FROM user_mailboxes WHERE id=? AND user_id=?")
    .get(id, userId) as MailboxRow | undefined;
  if (!existing) {
    return { ok: false, status: 404, error: "not_found", message: "IMAP 邮箱连接不存在" };
  }
  if (readCredentialsKey().length !== 32) {
    return { ok: false, status: 400, error: "invalid_request", message: "服务端未配置 32 字节凭据加密密钥" };
  }
  let nextHost = existing.host;
  if (input.host !== undefined) {
    if (typeof input.host !== "string" || !input.host.trim()) {
      return { ok: false, status: 400, error: "invalid_request", message: "IMAP 主机不能为空" };
    }
    nextHost = input.host.trim();
  }
  let nextPort = existing.port;
  if (input.port !== undefined) {
    const parsedPort = parseOptionalPort(input.port);
    if (parsedPort === "invalid" || parsedPort === undefined) {
      return { ok: false, status: 400, error: "invalid_port", message: "IMAP 端口无效" };
    }
    nextPort = parsedPort;
  }
  let nextUsername = existing.username;
  if (input.username !== undefined) {
    if (typeof input.username !== "string" || !input.username.trim()) {
      return { ok: false, status: 400, error: "invalid_request", message: "IMAP 用户名不能为空" };
    }
    nextUsername = input.username.trim();
  }
  let effectivePassword: string;
  let nextSecret = existing.secret;
  if (input.password !== undefined) {
    if (typeof input.password !== "string" || !input.password) {
      return { ok: false, status: 400, error: "invalid_request", message: "密码或授权码不能为空" };
    }
    effectivePassword = input.password;
    nextSecret = encryptSecret(input.password);
  } else {
    try {
      effectivePassword = decryptSecret(existing.secret);
    } catch {
      return { ok: false, status: 400, error: "invalid_credentials", message: "现有凭据无法解密，请在更新时重新提供密码或授权码" };
    }
  }
  let nextSmtpHost: string | null = existing.smtp_host ?? null;
  if (input.smtp_host !== undefined) {
    if (input.smtp_host === null || (typeof input.smtp_host === "string" && input.smtp_host.trim() === "")) {
      nextSmtpHost = null;
    } else if (typeof input.smtp_host === "string") {
      nextSmtpHost = input.smtp_host.trim();
    } else {
      return { ok: false, status: 400, error: "invalid_request", message: "SMTP 主机格式无效" };
    }
  }
  let nextSmtpPort: number | null;
  if (input.smtp_port === undefined) {
    nextSmtpPort = nextSmtpHost ? (existing.smtp_port ?? 465) : null;
  } else if (input.smtp_port === null || input.smtp_port === "") {
    nextSmtpPort = nextSmtpHost ? 465 : null;
  } else {
    const parsedSmtpPort = parseOptionalPort(input.smtp_port);
    if (parsedSmtpPort === "invalid") {
      return { ok: false, status: 400, error: "invalid_smtp_port", message: "SMTP 端口无效" };
    }
    nextSmtpPort = nextSmtpHost ? (parsedSmtpPort ?? 465) : null;
  }
  let nextSmtpUsername: string | null;
  if (input.smtp_username === undefined) {
    nextSmtpUsername = nextSmtpHost ? (existing.smtp_username ?? null) : null;
  } else if (input.smtp_username === null || (typeof input.smtp_username === "string" && input.smtp_username.trim() === "")) {
    nextSmtpUsername = null;
  } else if (typeof input.smtp_username === "string") {
    nextSmtpUsername = nextSmtpHost ? input.smtp_username.trim() : null;
  } else {
    return { ok: false, status: 400, error: "invalid_request", message: "SMTP 用户名格式无效" };
  }
  try {
    await assertSafeMailHost(nextHost);
    if (nextSmtpHost) await assertSafeMailHost(nextSmtpHost);
  } catch (error) {
    if (error instanceof MailHostError) {
      return { ok: false, status: 400, error: error.code, message: error.message };
    }
    return { ok: false, status: 400, error: "invalid_host", message: "邮件服务器主机名无效" };
  }
  let status: "connected" | "error" = "connected";
  let lastError: string | null = null;
  const lastCheckedAt = new Date().toISOString();
  try {
    await new ImapSmtpProvider({
      host: nextHost,
      user: nextUsername,
      pass: effectivePassword,
      port: nextPort,
    }).listMailboxes();
  } catch {
    status = "error";
    lastError = "IMAP connection or authentication failed";
  }
  db.prepare(
    "UPDATE user_mailboxes SET host=?, port=?, username=?, secret=?, status=?, last_error=?, last_checked_at=?, smtp_host=?, smtp_port=?, smtp_username=? WHERE id=? AND user_id=?",
  ).run(
    nextHost,
    nextPort,
    nextUsername,
    nextSecret,
    status,
    lastError,
    lastCheckedAt,
    nextSmtpHost,
    nextSmtpPort,
    nextSmtpUsername,
    existing.id,
    userId,
  );
  emitMailboxChange({ userId, connectionId: existing.id, action: "updated", status });
  return {
    ok: true,
    status: 200,
    value: {
      ok: true,
      mailboxId: existing.id,
      address: existing.address,
      status,
      host: nextHost,
      port: nextPort,
      username: nextUsername,
      smtpConfigured: Boolean(nextSmtpHost),
      ...(status === "error" ? { message: IMAP_UPDATE_FAILURE_HINT } : {}),
    },
  };
}

export function startOAuthConnect(
  userId: string,
  provider: OAuthProviderName,
  options?: { client?: "web" | "mobile"; codeChallenge?: string },
): MailboxOpResult<OAuthStartResult> {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  const stateOptions = {
    ...(options?.client ? { client: options.client } : {}),
    ...(options?.codeChallenge ? { codeChallenge: options.codeChallenge } : {}),
  };
  if (provider === "microsoft") {
    const config = graphOAuthConfig();
    if (!config) {
      return {
        ok: false,
        status: 503,
        error: "oauth_not_configured",
        message: "本站尚未配置 Microsoft 365 应用。请管理员在自己的 Azure 应用注册中登记回调地址，并设置 MS_CLIENT_ID、MS_CLIENT_SECRET、MS_TENANT、MS_REDIRECT_URI。",
        details: { missing: microsoftOAuthMissing() },
      };
    }
    const state = oauthStateStore.issue(userId, { provider: "microsoft", tenant: config.tenant, ...stateOptions });
    const authorizeUrl = `${graphEndpoints(config.tenant).authorizeBase}/authorize?${new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: config.redirectUri,
      response_mode: "query",
      scope: GRAPH_OAUTH_SCOPE,
      state,
    })}`;
    return { ok: true, status: 200, value: { ok: true, provider: "microsoft", authorizeUrl } };
  }
  if (provider === "outlook") {
    const config = graphOAuthConfig();
    if (!config) {
      return {
        ok: false,
        status: 503,
        error: "oauth_not_configured",
        message: "个人 Outlook.com 与 Microsoft 365 使用同一组应用凭据，但授权租户固定为 consumers。请设置 MS_CLIENT_ID、MS_CLIENT_SECRET、MS_REDIRECT_URI。Azure 应用需要允许个人 Microsoft 账户。",
        details: { missing: microsoftOAuthMissing() },
      };
    }
    const state = oauthStateStore.issue(userId, { provider: "microsoft", tenant: "consumers", ...stateOptions });
    const authorizeUrl = `${graphEndpoints("consumers").authorizeBase}/authorize?${new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: config.redirectUri,
      response_mode: "query",
      scope: GRAPH_OAUTH_SCOPE,
      state,
    })}`;
    return { ok: true, status: 200, value: { ok: true, provider: "outlook", authorizeUrl, tenant: "consumers" } };
  }
  if (provider === "google") {
    const missing = googleOAuthMissing();
    const config = googleOAuthConfig();
    if (!config) {
      return {
        ok: false,
        status: 503,
        error: "oauth_not_configured",
        message: `本站尚未配置 Google OAuth 应用。请在客户自己的 Google Cloud 项目里启用 Gmail API，把回调地址登记为与 GOOGLE_REDIRECT_URI 完全一致的 ${"/api/account/oauth/google/callback"}，并设置 ${missing.join("、") || "GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET、GOOGLE_REDIRECT_URI"}。`,
        details: { missing },
      };
    }
    const state = oauthStateStore.issue(userId, { provider: "google", tenant: "google", ...stateOptions });
    const authorizeUrl = `${gmailEndpoints().authorize}?${new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: config.redirectUri,
      scope: GMAIL_OAUTH_SCOPE,
      state,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
    })}`;
    return { ok: true, status: 200, value: { ok: true, provider: "google", authorizeUrl } };
  }
  return { ok: false, status: 400, error: "invalid_provider", message: "provider 必须是 google、microsoft 或 outlook" };
}

export function setMailboxConnectionEnabled(
  userId: string,
  connectionId: string,
  enabled: unknown,
): MailboxOpResult<{ ok: true; enabled: boolean; status: string }> {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  if (typeof enabled !== "boolean") {
    return { ok: false, status: 400, error: "invalid_request", message: "enabled 必须是布尔值" };
  }
  const id = typeof connectionId === "string" ? connectionId.trim() : "";
  if (!id) return { ok: false, status: 400, error: "invalid_request", message: "请提供有效的 connectionId" };
  const row = db.prepare("SELECT address FROM user_mailboxes WHERE id=? AND user_id=?").get(id, userId) as { address: string } | undefined;
  const enabledFlag = enabled ? 1 : 0;
  let status: string;
  if (row) {
    if (enabled) {
      db.prepare(
        "UPDATE user_mailboxes SET enabled=1, status = CASE WHEN status IN ('needs_reauth', 'error') THEN status ELSE 'connected' END WHERE user_id=? AND address=?",
      ).run(userId, row.address);
      const rows = db
        .prepare("SELECT status FROM user_mailboxes WHERE user_id=? AND address=?")
        .all(userId, row.address) as Array<{ status: string }>;
      status = foldedMailboxStatus(rows.map((item) => item.status || "connected"));
    } else {
      db.prepare(
        "UPDATE user_mailboxes SET enabled=0, status = CASE WHEN status IN ('needs_reauth', 'error') THEN status ELSE 'disabled' END WHERE user_id=? AND address=?",
      ).run(userId, row.address);
      status = "disabled";
    }
  } else {
    const oauthRow = db
      .prepare("SELECT status FROM user_oauth_connections WHERE id=? AND user_id=?")
      .get(id, userId) as { status: string } | undefined;
    if (!oauthRow) {
      return { ok: false, status: 404, error: "not_found", message: "邮箱连接不存在" };
    }
    const preserved = oauthRow.status === "needs_reauth" || oauthRow.status === "error";
    const dbStatus = enabled
      ? preserved
        ? oauthRow.status
        : "connected"
      : preserved
        ? oauthRow.status
        : "disabled";
    db.prepare("UPDATE user_oauth_connections SET enabled=?, status=?, updated_at=? WHERE id=? AND user_id=?").run(
      enabledFlag,
      dbStatus,
      new Date().toISOString(),
      id,
      userId,
    );
    status = enabled ? dbStatus : "disabled";
  }
  emitMailboxChange({ userId, connectionId: id, action: enabled ? "enabled" : "disabled", status });
  return { ok: true, status: 200, value: { ok: true, enabled, status } };
}

export function signatureForConnection(connectionId: string | null): MailboxSignature {
  if (!db || !connectionId) return { text: "", enabled: true };
  const row = db
    .prepare("SELECT signature, enabled FROM mailbox_signatures WHERE connection_id=?")
    .get(connectionId) as { signature: string; enabled: number } | undefined;
  if (!row) return { text: "", enabled: true };
  return { text: row.signature, enabled: !!row.enabled };
}

export function setMailboxConnectionSignature(
  userId: string,
  connectionId: string,
  input: { signature?: unknown; enabled?: unknown },
): MailboxOpResult<{ ok: true; connectionId: string; signature: string; signatureEnabled: boolean }> {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  const id = typeof connectionId === "string" ? connectionId.trim() : "";
  if (!id) return { ok: false, status: 400, error: "invalid_request", message: "请提供有效的 connectionId" };
  const ownsImap = db.prepare("SELECT id FROM user_mailboxes WHERE id=? AND user_id=?").get(id, userId) as { id: string } | undefined;
  const ownsOauth = ownsImap
    ? undefined
    : (db.prepare("SELECT id FROM user_oauth_connections WHERE id=? AND user_id=?").get(id, userId) as { id: string } | undefined);
  if (!ownsImap && !ownsOauth) {
    return { ok: false, status: 404, error: "not_found", message: "邮箱连接不存在" };
  }
  const hasSignature = input?.signature !== undefined;
  const hasEnabled = input?.enabled !== undefined;
  if (!hasSignature && !hasEnabled) {
    return { ok: false, status: 400, error: "invalid_request", message: "请至少提供 signature 或 enabled" };
  }
  let validatedSignature: string | undefined;
  if (hasSignature) {
    const validated = validateSignatureInput(input.signature);
    if (!validated.ok) {
      return { ok: false, status: 400, error: validated.error, message: validated.message };
    }
    validatedSignature = validated.text;
  }
  if (hasEnabled && typeof input.enabled !== "boolean") {
    return { ok: false, status: 400, error: "invalid_request", message: "enabled 必须是布尔值" };
  }
  const current = signatureForConnection(id);
  const nextSignature = validatedSignature ?? current.text;
  const nextEnabled = hasEnabled ? (input.enabled as boolean) : current.enabled;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO mailbox_signatures (connection_id, signature, enabled, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(connection_id) DO UPDATE SET
       signature=excluded.signature,
       enabled=excluded.enabled,
       updated_at=excluded.updated_at`,
  ).run(id, nextSignature, nextEnabled ? 1 : 0, now);
  return {
    ok: true,
    status: 200,
    value: {
      ok: true,
      connectionId: id,
      signature: nextSignature,
      signatureEnabled: nextEnabled,
    },
  };
}

export function deleteMailboxConnection(
  userId: string,
  connectionId: string,
): MailboxOpResult<{ ok: true; connectionId: string }> {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  const id = typeof connectionId === "string" ? connectionId.trim() : "";
  if (!id) return { ok: false, status: 400, error: "invalid_request", message: "请提供有效的 connectionId" };
  const row = db.prepare("SELECT address FROM user_mailboxes WHERE id=? AND user_id=?").get(id, userId) as { address: string } | undefined;
  if (row) {
    const matchingIds = db
      .prepare("SELECT id FROM user_mailboxes WHERE user_id=? AND address=?")
      .all(userId, row.address) as Array<{ id: string }>;
    db.prepare("DELETE FROM user_mailboxes WHERE user_id=? AND address=?").run(userId, row.address);
    const deleteSig = db.prepare("DELETE FROM mailbox_signatures WHERE connection_id=?");
    for (const item of matchingIds) {
      deleteSig.run(item.id);
    }
  } else {
    const deleted = db.prepare("DELETE FROM user_oauth_connections WHERE id=? AND user_id=?").run(id, userId);
    if (!deleted.changes) {
      return { ok: false, status: 404, error: "not_found", message: "邮箱连接不存在" };
    }
    db.prepare("DELETE FROM mailbox_signatures WHERE connection_id=?").run(id);
  }
  emitMailboxChange({ userId, connectionId: id, action: "deleted" });
  return { ok: true, status: 200, value: { ok: true, connectionId: id } };
}

function updateOAuthRefreshToken(id: string, refreshToken: string): void {
  if (!db || readCredentialsKey().length !== 32) return;
  db.prepare("UPDATE user_oauth_connections SET refresh_token_cipher=?, updated_at=? WHERE id=?").run(encryptSecret(refreshToken), new Date().toISOString(), id);
}

function markOAuthNeedsReauth(id: string, message: string): void {
  if (!db) return;
  db.prepare("UPDATE user_oauth_connections SET status='needs_reauth', last_error=?, updated_at=? WHERE id=?").run(message, new Date().toISOString(), id);
}

function oauthRedirect(res: ServerResponse, outcome: string, provider?: string): void {
  const params = new URLSearchParams({ oauth: outcome });
  if (provider) params.set("provider", provider);
  res.writeHead(302, { location: `${publicBasePath()}/onboarding/connect?${params}` });
  res.end();
}

function mobileOAuthRedirect(res: ServerResponse, outcome: string, provider: string, handoff?: string): void {
  const params = new URLSearchParams({ oauth: outcome, provider });
  if (handoff) params.set("handoff", handoff);
  res.writeHead(302, {
    location: `nxinbox://oauth-complete?${params}`,
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  });
  res.end();
}

type GraphTokenExchange = { accessToken: string; refreshToken: string; scope: string };

async function exchangeGraphToken(config: GraphOAuthConfig, code: string, tenant = config.tenant): Promise<GraphTokenExchange | null> {
  try {
    const response = await fetch(`${graphEndpoints(tenant).authorizeBase}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: config.redirectUri,
        scope: GRAPH_OAUTH_SCOPE,
      }).toString(),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { access_token?: string; refresh_token?: string; scope?: string };
    if (!payload.access_token || !payload.refresh_token) return null;
    return { accessToken: payload.access_token, refreshToken: payload.refresh_token, scope: payload.scope ?? GRAPH_OAUTH_SCOPE };
  } catch {
    return null;
  }
}

function microsoftOAuthMissing(): string[] {
  const missing: string[] = [];
  if (!(process.env.MS_CLIENT_ID ?? "").trim()) missing.push("MS_CLIENT_ID");
  if (!(process.env.MS_CLIENT_SECRET ?? "").trim()) missing.push("MS_CLIENT_SECRET");
  if (!(process.env.MS_REDIRECT_URI ?? "").trim()) missing.push("MS_REDIRECT_URI");
  return missing;
}

function saveOAuthConnection(userId: string, provider: "microsoft" | "google", address: string, refreshToken: string, scope: string, tenant: string): void {
  const now = new Date().toISOString();
  const existing = db!.prepare("SELECT id FROM user_oauth_connections WHERE user_id=? AND provider=? AND address=?").get(userId, provider, address) as { id: string } | undefined;
  if (existing) {
    db!.prepare("UPDATE user_oauth_connections SET refresh_token_cipher=?, scope=?, status='connected', enabled=1, last_error=NULL, tenant=?, updated_at=? WHERE id=?").run(encryptSecret(refreshToken), scope, tenant, now, existing.id);
    emitMailboxChange({ userId, connectionId: existing.id, action: "connected", status: "connected" });
    return;
  }
  const prefix = provider === "google" ? "user-gmail" : "user-graph";
  const newId = `${prefix}-${randomBytes(12).toString("hex")}`;
  db!.prepare("INSERT INTO user_oauth_connections (id,user_id,provider,address,refresh_token_cipher,scope,status,enabled,created_at,updated_at,tenant) VALUES (?,?,?,?,?,?,'connected',1,?,?,?)").run(newId, userId, provider, address, encryptSecret(refreshToken), scope, now, now, tenant);
  emitMailboxChange({ userId, connectionId: newId, action: "connected", status: "connected" });
}

async function exchangeGoogleToken(config: { clientId: string; clientSecret: string; redirectUri: string }, code: string): Promise<GraphTokenExchange | null> {
  try {
    const response = await fetch(gmailEndpoints().token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: config.redirectUri,
      }).toString(),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { access_token?: string; refresh_token?: string; scope?: string };
    if (!payload.access_token || !payload.refresh_token) return null;
    return { accessToken: payload.access_token, refreshToken: payload.refresh_token, scope: payload.scope ?? GMAIL_OAUTH_SCOPE };
  } catch {
    return null;
  }
}

async function googleProfileAddress(accessToken: string): Promise<string | null> {
  try {
    const response = await fetch(gmailEndpoints().userinfo, { headers: { authorization: `Bearer ${accessToken}` } });
    if (!response.ok) return null;
    const profile = (await response.json()) as { email?: string };
    const address = (profile.email ?? "").trim().toLowerCase();
    return address || null;
  } catch {
    return null;
  }
}

async function graphProfileAddress(accessToken: string): Promise<string | null> {
  try {
    const response = await fetch(`${graphEndpoints().graphBase}/me`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) return null;
    const profile = (await response.json()) as { mail?: string | null; userPrincipalName?: string };
    const address = (profile.mail || profile.userPrincipalName || "").trim().toLowerCase();
    return address || null;
  } catch {
    return null;
  }
}

type AccessIdentity = {
  actor: string;
  scopes: Set<"read" | "draft" | "send" | "organize">;
  userId?: string;
  boundMailboxIds?: string[];
};

function publicBasePath(): string {
  const name = (process.env.NX_INBOX_PUBLIC_BASE ?? "/nx-inbox").replace(/^\/+|\/+$/g, "");
  return name ? `/${name}` : "";
}
function requestHeader(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return String(Array.isArray(value) ? value[0] ?? "" : value ?? "").split(",")[0].trim();
}
function requestServerBaseUrl(req: IncomingMessage): string {
  const trustProxy = isProxyTrusted();
  const forwarded = trustProxy ? requestHeader(req, "x-forwarded-proto").toLowerCase() : "";
  const proto = forwarded === "https" || forwarded === "http" ? forwarded : req.socket && (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
  const host = (trustProxy ? requestHeader(req, "x-forwarded-host") : "") || requestHeader(req, "host");
  const base = publicBasePath();
  return host ? `${proto}://${host}${base}` : base || "/";
}
function requestMcpUrl(req: IncomingMessage): string {
  const base = requestServerBaseUrl(req);
  return base === "/" ? "/mcp" : `${base}/mcp`;
}
function bearerValue(req: IncomingMessage): string | null {
  const value = req.headers.authorization;
  if (typeof value !== "string" || !value.startsWith("Bearer ")) return null;
  const token = value.slice(7).trim();
  return token || null;
}
function accessibleImapRows(userId: string): MailboxRow[] {
  if (!db) return [];
  const owned = db.prepare("SELECT id,address,host,port,username,secret,smtp_host,smtp_port,smtp_username FROM user_mailboxes WHERE user_id=? AND enabled=1").all(userId) as MailboxRow[];
  const granted = db.prepare(
    `SELECT m.id,m.address,m.host,m.port,m.username,m.secret,m.smtp_host,m.smtp_port,m.smtp_username
     FROM mailbox_grants g JOIN user_mailboxes m ON m.id=g.mailbox_id
     WHERE g.user_id=? AND m.user_id!=? AND m.enabled=1 AND g.level IN ('read','draft','organize','confirm')`,
  ).all(userId, userId) as MailboxRow[];
  const byId = new Map<string, MailboxRow>();
  for (const row of [...owned, ...granted]) byId.set(row.id, row);
  return [...byId.values()];
}

function accessibleOauthRows(userId: string): Array<{ id: string; address: string; provider: string; tenant: string | null; refresh_token_cipher: string }> {
  if (!db) return [];
  const owned = db.prepare("SELECT id,address,provider,tenant,refresh_token_cipher FROM user_oauth_connections WHERE user_id=? AND enabled=1").all(userId) as Array<{ id: string; address: string; provider: string; tenant: string | null; refresh_token_cipher: string }>;
  const granted = db.prepare(
    `SELECT c.id,c.address,c.provider,c.tenant,c.refresh_token_cipher
     FROM mailbox_grants g JOIN user_oauth_connections c ON c.id=g.mailbox_id
     WHERE g.user_id=? AND c.user_id!=? AND c.enabled=1 AND g.level IN ('read','draft','organize','confirm')`,
  ).all(userId, userId) as Array<{ id: string; address: string; provider: string; tenant: string | null; refresh_token_cipher: string }>;
  const byId = new Map<string, { id: string; address: string; provider: string; tenant: string | null; refresh_token_cipher: string }>();
  for (const row of [...owned, ...granted]) byId.set(row.id, row);
  return [...byId.values()];
}

function providersForUser(userId: string, fallback: ProviderRegistry, boundMailboxIds?: string[]): ProviderRegistry {
  if (!db) return fallback;
  const bound = boundMailboxIds ? new Set(boundMailboxIds) : null;
  const hasCredentialsKey = readCredentialsKey().length === 32;
  const rows = hasCredentialsKey ? accessibleImapRows(userId).filter((row) => !bound || bound.has(row.id)) : [];
  const configs: ImapConfig[] = rows.flatMap((row) => {
    try {
      return [{
        host: row.host,
        port: row.port,
        user: row.username,
        pass: decryptSecret(row.secret),
        idPrefix: row.id,
        address: row.address,
        smtpHost: row.smtp_host || undefined,
        smtpPort: row.smtp_port ?? undefined,
        smtpUser: row.smtp_username || undefined,
      }];
    } catch { return []; }
  });
  const oauthRows = hasCredentialsKey ? accessibleOauthRows(userId).filter((row) => !bound || bound.has(row.id)) : [];
  const microsoft = graphOAuthConfig();
  const google = googleOAuthConfig();
  const extra: Provider[] = [];
  for (const row of oauthRows) {
    let refreshToken: string;
    try {
      refreshToken = decryptSecret(row.refresh_token_cipher);
    } catch { continue; }
    if (row.provider === "google") {
      if (!google) continue;
      extra.push(new GmailApiProvider({
        connectionId: row.id,
        address: row.address,
        refreshToken,
        clientId: google.clientId,
        clientSecret: google.clientSecret,
        onRefreshTokenRotated: (token) => updateOAuthRefreshToken(row.id, token),
        onAuthorizationLost: (message) => markOAuthNeedsReauth(row.id, message),
      }));
      continue;
    }
    if (!microsoft) continue;
    const tenant = row.tenant?.trim() || "organizations";
    extra.push(new GraphProvider({
      connectionId: row.id,
      address: row.address,
      refreshToken,
      clientId: microsoft.clientId,
      clientSecret: microsoft.clientSecret,
      endpoints: graphEndpoints(tenant),
      onRefreshTokenRotated: (token) => updateOAuthRefreshToken(row.id, token),
      onAuthorizationLost: (message) => markOAuthNeedsReauth(row.id, message),
    }));
  }
  return new ProviderRegistry(configs, false, false, extra);
}

export function accessibleConnectionIdsForUser(userId: string): string[] {
  if (!db) return [];
  return [
    ...accessibleImapRows(userId).map((row) => row.id),
    ...accessibleOauthRows(userId).map((row) => row.id),
  ];
}

export function providerForUserConnection(userId: string, connectionId: string): Provider | null {
  const registry = providersForUser(userId, new ProviderRegistry([], false, false), [connectionId]);
  return registry.listProviders().find((provider) => provider.cacheConnectionId?.() === connectionId) ?? null;
}

export function watchableConnectionsForUsers(
  userIds: Iterable<string>,
  options: {
    webhooksByUser?: Map<string, WebhookTarget[]>;
    pushUserIds?: ReadonlySet<string>;
  } = {},
): WatchableConnection[] {
  if (!db || readCredentialsKey().length !== 32) return [];
  const uniqueUsers = [...new Set([...userIds].filter(Boolean))];
  if (uniqueUsers.length === 0) return [];
  const hasExplicitModes =
    options.webhooksByUser !== undefined || options.pushUserIds !== undefined;
  const webhooksByUser = options.webhooksByUser ?? new Map<string, WebhookTarget[]>();
  const pushUsers =
    options.pushUserIds ?? (hasExplicitModes ? new Set<string>() : new Set(uniqueUsers));

  const microsoft = graphOAuthConfig();
  const google = googleOAuthConfig();
  const byConnection = new Map<string, WatchableConnection>();
  const pushSets = new Map<string, Set<string>>();

  const addOrMerge = (
    connId: string,
    userId: string,
    userHooks: WebhookTarget[],
    isPushUser: boolean,
    build: () => WatchableConnection | null,
  ) => {
    const matched = userHooks.filter(
      (hook) => hook.mailboxIds.length === 0 || hook.mailboxIds.includes(connId),
    );
    if (!matched.length && !isPushUser) return;
    const existing = byConnection.get(connId);
    if (existing) {
      if (connectionOwner(connId) === userId) {
        existing.userId = userId;
      }
      for (const hook of matched) {
        if (!existing.webhooks.some((w) => w.id === hook.id)) {
          existing.webhooks.push(hook);
        }
      }
      if (isPushUser) {
        existing.hasMobilePush = true;
        pushSets.get(connId)!.add(userId);
      }
      return;
    }
    const created = build();
    if (!created) return;
    created.webhooks = [...matched];
    if (isPushUser) {
      created.hasMobilePush = true;
      pushSets.set(connId, new Set([userId]));
    } else {
      pushSets.set(connId, new Set());
    }
    byConnection.set(connId, created);
  };

  for (const userId of uniqueUsers) {
    const userHooks = webhooksByUser.get(userId) ?? [];
    const isPushUser = pushUsers.has(userId);
    if (!userHooks.length && !isPushUser) continue;

    for (const row of accessibleImapRows(userId)) {
      addOrMerge(row.id, userId, userHooks, isPushUser, () => {
        let pass: string;
        try {
          pass = decryptSecret(row.secret);
        } catch {
          return null;
        }
        const imapConfig: ImapConfig = {
          host: row.host,
          port: row.port,
          user: row.username,
          pass,
          idPrefix: row.id,
          address: row.address,
          smtpHost: row.smtp_host || undefined,
          smtpPort: row.smtp_port ?? undefined,
          smtpUser: row.smtp_username || undefined,
        };
        return {
          connectionId: row.id,
          userId,
          kind: "imap",
          address: row.address,
          provider: new ImapSmtpProvider(imapConfig),
          imapConfig,
          webhooks: [],
        };
      });
    }

    for (const row of accessibleOauthRows(userId)) {
      addOrMerge(row.id, userId, userHooks, isPushUser, () => {
        let refreshToken: string;
        try {
          refreshToken = decryptSecret(row.refresh_token_cipher);
        } catch {
          return null;
        }
        if (row.provider === "google") {
          if (!google) return null;
          return {
            connectionId: row.id,
            userId,
            kind: "gmail",
            address: row.address,
            provider: new GmailApiProvider({
              connectionId: row.id,
              address: row.address,
              refreshToken,
              clientId: google.clientId,
              clientSecret: google.clientSecret,
              onRefreshTokenRotated: (token) => updateOAuthRefreshToken(row.id, token),
              onAuthorizationLost: (message) => markOAuthNeedsReauth(row.id, message),
            }),
            webhooks: [],
          };
        }
        if (!microsoft) return null;
        const tenant = row.tenant?.trim() || "organizations";
        return {
          connectionId: row.id,
          userId,
          kind: "outlook",
          address: row.address,
          provider: new GraphProvider({
            connectionId: row.id,
            address: row.address,
            refreshToken,
            clientId: microsoft.clientId,
            clientSecret: microsoft.clientSecret,
            endpoints: graphEndpoints(tenant),
            onRefreshTokenRotated: (token) => updateOAuthRefreshToken(row.id, token),
            onAuthorizationLost: (message) => markOAuthNeedsReauth(row.id, message),
          }),
          webhooks: [],
        };
      });
    }
  }

  return [...byConnection.values()].map((conn) => {
    const users = [...(pushSets.get(conn.connectionId) ?? [])];
    return users.length ? { ...conn, pushUserIds: users } : conn;
  });
}

function loadOrIssueAccessToken(userId: string): string {
  if (readCredentialsKey().length !== 32) throw new Error("access token is unavailable until NX_INBOX_CREDENTIALS_KEY is configured");
  const existing = db!.prepare("SELECT secret FROM user_api_tokens WHERE user_id=?").get(userId) as { secret: string } | undefined;
  if (existing) return decryptSecret(existing.secret);
  const token = `nxi_${randomBytes(32).toString("base64url")}`;
  db!.prepare("INSERT INTO user_api_tokens (token_hash,user_id,secret,created_at) VALUES (?,?,?,?)").run(hash(token), userId, encryptSecret(token), new Date().toISOString());
  return token;
}
function rotateAccessToken(userId: string): string {
  db!.prepare("DELETE FROM user_api_tokens WHERE user_id=?").run(userId);
  return loadOrIssueAccessToken(userId);
}
export function isMcpDirectSendEnabled(userId: string): boolean {
  if (!db) return false;
  const row = db.prepare("SELECT mcp_direct_send FROM users WHERE id=?").get(userId) as
    | { mcp_direct_send: number }
    | undefined;
  return Boolean(row?.mcp_direct_send);
}

export function setMcpDirectSendEnabled(
  userId: string,
  enabled: unknown,
): { ok: true; mcpDirectSend: boolean; scopes: Array<"read" | "draft" | "organize" | "send"> } | { ok: false; status: number; error: string; message: string } {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  if (typeof enabled !== "boolean") {
    return { ok: false, status: 400, error: "invalid_request", message: "enabled 必须是布尔值" };
  }
  const updated = db.prepare("UPDATE users SET mcp_direct_send=? WHERE id=?").run(enabled ? 1 : 0, userId);
  if (updated.changes !== 1) {
    return { ok: false, status: 404, error: "not_found", message: "用户不存在" };
  }
  return {
    ok: true,
    mcpDirectSend: enabled,
    scopes: enabled ? ["read", "draft", "organize", "send"] : ["read", "draft", "organize"],
  };
}

function accessConfigBody(req: IncomingMessage, userId: string, accessToken: string): Record<string, unknown> {
  const mcpDirectSend = isMcpDirectSendEnabled(userId);
  return {
    transport: "Streamable HTTP",
    path: "/mcp",
    mcpUrl: requestMcpUrl(req),
    authorizationHeader: "Authorization",
    accessToken,
    mcpDirectSend,
    scopes: mcpDirectSend ? ["read", "draft", "organize", "send"] : ["read", "draft", "organize"],
  };
}

export function accountBearerIdentity(req: IncomingMessage): AccessIdentity | null {
  if (!db) return null;
  const token = bearerValue(req);
  if (!token) return null;
  const requireVerification = isEmailVerificationRequired();
  const legacy = db.prepare("SELECT u.id, u.verified, u.mcp_direct_send FROM user_api_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=?").get(hash(token)) as { id: string; verified: number; mcp_direct_send: number } | undefined;
  if (legacy) {
    if (requireVerification && !legacy.verified) return null;
    const scopes = new Set<"read" | "draft" | "send" | "organize">(["read", "draft", "organize"]);
    if (legacy.mcp_direct_send) scopes.add("send");
    return { actor: legacy.id, userId: legacy.id, scopes };
  }
  const named = db.prepare(
    "SELECT t.profile, t.mailbox_ids, u.id, u.verified, u.mcp_direct_send FROM access_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.revoked_at IS NULL",
  ).get(hash(token)) as { profile: string; mailbox_ids: string; id: string; verified: number; mcp_direct_send: number } | undefined;
  if (!named || (requireVerification && !named.verified) || !isTokenProfile(named.profile)) return null;
  let mailboxIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse(named.mailbox_ids);
    if (Array.isArray(parsed)) mailboxIds = parsed.filter((item): item is string => typeof item === "string");
  } catch {
    mailboxIds = [];
  }
  const scopes = new Set<"read" | "draft" | "send" | "organize">(scopesForProfile(named.profile));
  if (named.mcp_direct_send) scopes.add("send");
  return {
    actor: named.id,
    userId: named.id,
    scopes,
    boundMailboxIds: mailboxIds,
  };
}

export function accountProviders(req: IncomingMessage, fallback: ProviderRegistry, userId?: string, boundMailboxIds?: string[]): ProviderRegistry {
  const hasSessionHeader = Boolean(req.headers.cookie || req.headers["x-nx-session"]);
  const resolvedUserId = userId ?? currentUser(req)?.id ?? (hasSessionHeader ? undefined : accountBearerIdentity(req)?.userId);
  if (!resolvedUserId) return fallback;
  const bound = boundMailboxIds ?? (userId || hasSessionHeader ? undefined : accountBearerIdentity(req)?.boundMailboxIds);
  return providersForUser(resolvedUserId, fallback, bound);
}

type ConnectionRecord = { id: string; address: string; ownerId: string; ownerEmail: string };

function listSharedMailboxConnections(
  userId: string,
): Array<{ id: string; address: string; level: MailboxLevel; shared: true }> {
  return listConnections()
    .filter((conn) => conn.ownerId !== userId)
    .flatMap((conn) => {
      const level = mailboxLevelFor(userId, conn.id);
      return level !== "none" ? [{ id: conn.id, address: conn.address, level, shared: true as const }] : [];
    });
}

function listConnections(): ConnectionRecord[] {
  if (!db) return [];
  const imap = db.prepare(
    "SELECT m.id AS id, m.address AS address, m.user_id AS ownerId, u.email AS ownerEmail FROM user_mailboxes m JOIN users u ON u.id=m.user_id ORDER BY m.created_at, m.address",
  ).all() as ConnectionRecord[];
  const oauth = db.prepare(
    "SELECT c.id AS id, c.address AS address, c.user_id AS ownerId, u.email AS ownerEmail FROM user_oauth_connections c JOIN users u ON u.id=c.user_id ORDER BY c.created_at, c.address",
  ).all() as ConnectionRecord[];
  return [...imap, ...oauth];
}

export function connectionOwner(connectionId: string): string | null {
  if (!db) return null;
  const imap = db.prepare("SELECT user_id FROM user_mailboxes WHERE id=?").get(connectionId) as { user_id: string } | undefined;
  if (imap) return imap.user_id;
  const oauth = db.prepare("SELECT user_id FROM user_oauth_connections WHERE id=?").get(connectionId) as { user_id: string } | undefined;
  return oauth?.user_id ?? null;
}

export function approvalRecipientsForMailbox(mailboxId: string, excludeUserId = ""): string[] {
  if (!db || !mailboxId) return [];
  const connectionId = connectionIdForMailbox(mailboxId);
  if (!connectionId) return [];
  const recipients = new Set<string>();
  const ownerId = connectionOwner(connectionId);
  if (ownerId) recipients.add(ownerId);
  const granters = db
    .prepare("SELECT user_id FROM mailbox_grants WHERE mailbox_id=? AND level='confirm'")
    .all(connectionId) as Array<{ user_id: string }>;
  for (const row of granters) {
    if (row.user_id) recipients.add(row.user_id);
  }
  if (excludeUserId) recipients.delete(excludeUserId);
  return [...recipients];
}

export function connectionIdForMailbox(mailboxId: string): string | null {
  if (!db || !mailboxId) return null;
  const matches = listConnections()
    .map((connection) => connection.id)
    .filter((id) => mailboxId === id || mailboxId.startsWith(`${id}-`))
    .sort((left, right) => right.length - left.length);
  return matches[0] ?? null;
}

export function mailboxIsBound(identity: { boundMailboxIds?: readonly string[] }, mailboxId: string): boolean {
  if (!identity.boundMailboxIds) return true;
  const connectionId = connectionIdForMailbox(mailboxId);
  return identity.boundMailboxIds.some((bound) => {
    const boundConnectionId = connectionIdForMailbox(bound);
    if (connectionId && boundConnectionId && connectionId !== boundConnectionId) return false;
    return mailboxId === bound || mailboxId.startsWith(`${bound}-`) || connectionId === bound;
  });
}

export function connectionAddress(connectionId: string): string {
  return listConnections().find((connection) => connection.id === connectionId)?.address ?? "";
}

export function userEmail(userId: string): string {
  if (!db) return "";
  const row = db.prepare("SELECT email FROM users WHERE id=?").get(userId) as { email: string } | undefined;
  return row?.email ?? "";
}

export function findUserIdByEmail(email: string): string | null {
  if (!db) return null;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const row = db.prepare("SELECT id FROM users WHERE email=?").get(normalized) as { id: string } | undefined;
  return row?.id ?? null;
}

export type MailboxAccess =
  | { kind: "unmanaged" }
  | { kind: "connection"; connectionId: string; level: MailboxLevel };

export function mailboxAccessFor(userId: string, mailboxId: string): MailboxAccess {
  if (!db) return { kind: "unmanaged" };
  const connectionId = connectionIdForMailbox(mailboxId);
  if (!connectionId) return { kind: "unmanaged" };
  if (connectionOwner(connectionId) === userId) {
    return { kind: "connection", connectionId, level: "confirm" };
  }
  const grant = db.prepare("SELECT level FROM mailbox_grants WHERE user_id=? AND mailbox_id=?").get(userId, connectionId) as { level: string } | undefined;
  return {
    kind: "connection",
    connectionId,
    level: grant && isMailboxLevel(grant.level) ? grant.level : "none",
  };
}

export function mailboxLevelFor(userId: string, mailboxId: string): MailboxLevel {
  const access = mailboxAccessFor(userId, mailboxId);
  return access.kind === "connection" ? access.level : "none";
}

export function connectionIdsAtLevel(userId: string, needed: MailboxLevel): string[] {
  return listConnections()
    .filter((connection) => levelAllows(mailboxLevelFor(userId, connection.id), needed))
    .map((connection) => connection.id);
}

export function isAdmin(userId: string): boolean {
  if (!db) return false;
  const row = db.prepare("SELECT role FROM users WHERE id=?").get(userId) as { role: string } | undefined;
  return row?.role === "admin";
}

function allowlistAddresses(mailboxId: string): string[] {
  if (!db) return [];
  return (db.prepare("SELECT address FROM allowlist_entries WHERE mailbox_id=? ORDER BY address").all(mailboxId) as Array<{ address: string }>).map((row) => row.address);
}

function scopeEnabled(mailboxId: string): boolean {
  if (!db) return false;
  const row = db.prepare("SELECT enabled FROM allowlist_scopes WHERE mailbox_id=?").get(mailboxId) as { enabled: number } | undefined;
  return row?.enabled === 1;
}

export function readDryRunOverride(): boolean | null {
  if (!db) return null;
  const row = db.prepare("SELECT dry_run FROM instance_policy WHERE id=1").get() as { dry_run: number | null } | undefined;
  if (!row || row.dry_run === null || row.dry_run === undefined) return null;
  return row.dry_run === 1;
}

export function allowlistForConnection(connectionId: string | null): AllowlistPolicy {
  if (!db) return { enabled: false };
  if (connectionId && scopeEnabled(connectionId)) {
    return { enabled: true, addresses: allowlistAddresses(connectionId) };
  }
  if (scopeEnabled("")) {
    return { enabled: true, addresses: allowlistAddresses("") };
  }
  return { enabled: false };
}

export function quotaOverrideForConnection(connectionId: string | null): number | null {
  if (!db || !connectionId) return null;
  const row = db.prepare("SELECT hourly_limit FROM mailbox_quotas WHERE mailbox_id=?").get(connectionId) as { hourly_limit: number } | undefined;
  return row ? row.hourly_limit : null;
}

export type PolicyConnection = {
  mailboxId: string;
  address: string;
  ownerEmail: string;
  owned: boolean;
  hourlyLimit: number | null;
  allowlistEnabled: boolean;
  allowlist: string[];
};

export function readSendPolicy(userId: string): {
  dryRunOverride: boolean | null;
  canEdit: boolean;
  instanceAllowlist: { enabled: boolean; addresses: string[] };
  connections: PolicyConnection[];
} {
  const admin = isAdmin(userId);
  const connections = listConnections()
    .filter((connection) => admin || levelAllows(mailboxLevelFor(userId, connection.id), "read"))
    .map((connection) => ({
      mailboxId: connection.id,
      address: connection.address,
      ownerEmail: connection.ownerEmail,
      owned: connection.ownerId === userId,
      hourlyLimit: quotaOverrideForConnection(connection.id),
      allowlistEnabled: scopeEnabled(connection.id),
      allowlist: allowlistAddresses(connection.id),
    }));
  return {
    dryRunOverride: readDryRunOverride(),
    canEdit: admin,
    instanceAllowlist: { enabled: scopeEnabled(""), addresses: allowlistAddresses("") },
    connections,
  };
}

function replaceAllowlist(mailboxId: string, enabled: boolean, addresses: string[]): void {
  db!.prepare("INSERT INTO allowlist_scopes (mailbox_id, enabled) VALUES (?, ?) ON CONFLICT(mailbox_id) DO UPDATE SET enabled=excluded.enabled").run(mailboxId, enabled ? 1 : 0);
  db!.prepare("DELETE FROM allowlist_entries WHERE mailbox_id=?").run(mailboxId);
  const insert = db!.prepare("INSERT INTO allowlist_entries (mailbox_id, address) VALUES (?, ?)");
  for (const address of addresses) insert.run(mailboxId, address);
}

export function saveSendPolicy(
  userId: string,
  input: Record<string, unknown>,
): { ok: true } | { ok: false; status: number; error: string; message: string } {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  if (!isAdmin(userId)) return { ok: false, status: 403, error: "forbidden", message: "只有管理员可以修改发送策略" };
  if (typeof input.dryRun !== "boolean" && input.dryRun !== null) {
    return { ok: false, status: 400, error: "invalid_request", message: "dry-run 必须是布尔值" };
  }
  const instance = input.instanceAllowlist;
  if (!instance || typeof instance !== "object" || Array.isArray(instance)) {
    return { ok: false, status: 400, error: "invalid_request", message: "缺少全实例收件人名单" };
  }
  const instanceBody = instance as Record<string, unknown>;
  if (typeof instanceBody.enabled !== "boolean") {
    return { ok: false, status: 400, error: "invalid_request", message: "全实例名单开关无效" };
  }
  const instanceAddresses = parseEmailList(instanceBody.addresses);
  if (!instanceAddresses) return { ok: false, status: 400, error: "invalid_allowlist", message: "收件人名单里有无法识别的邮箱" };
  if (!Array.isArray(input.connections)) {
    return { ok: false, status: 400, error: "invalid_request", message: "缺少连接配额" };
  }
  const updates: Array<{ mailboxId: string; hourlyLimit: number | null; enabled: boolean; addresses: string[] }> = [];
  for (const item of input.connections) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, status: 400, error: "invalid_request", message: "连接配额无效" };
    }
    const row = item as Record<string, unknown>;
    const mailboxId = typeof row.mailboxId === "string" ? row.mailboxId : "";
    if (!connectionOwner(mailboxId)) return { ok: false, status: 400, error: "unknown_mailbox", message: "邮箱连接不存在" };
    let hourlyLimit: number | null = null;
    if (row.hourlyLimit !== null && row.hourlyLimit !== undefined && row.hourlyLimit !== "") {
      const value = Number(row.hourlyLimit);
      if (!Number.isInteger(value) || value < 0) {
        return { ok: false, status: 400, error: "invalid_quota", message: "连接配额必须是非负整数" };
      }
      hourlyLimit = value;
    }
    if (typeof row.allowlistEnabled !== "boolean") {
      return { ok: false, status: 400, error: "invalid_request", message: "连接名单开关无效" };
    }
    const addresses = parseEmailList(row.allowlist);
    if (!addresses) return { ok: false, status: 400, error: "invalid_allowlist", message: "收件人名单里有无法识别的邮箱" };
    updates.push({ mailboxId, hourlyLimit, enabled: row.allowlistEnabled, addresses });
  }
  const write = db.transaction(() => {
    if (input.dryRun === null) db!.prepare("DELETE FROM instance_policy WHERE id=1").run();
    else db!.prepare("INSERT INTO instance_policy (id, dry_run) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET dry_run=excluded.dry_run").run(input.dryRun ? 1 : 0);
    replaceAllowlist("", instanceBody.enabled === true, instanceAddresses);
    for (const update of updates) {
      if (update.hourlyLimit === null) db!.prepare("DELETE FROM mailbox_quotas WHERE mailbox_id=?").run(update.mailboxId);
      else db!.prepare("INSERT INTO mailbox_quotas (mailbox_id, hourly_limit) VALUES (?, ?) ON CONFLICT(mailbox_id) DO UPDATE SET hourly_limit=excluded.hourly_limit").run(update.mailboxId, update.hourlyLimit);
      replaceAllowlist(update.mailboxId, update.enabled, update.addresses);
    }
  });
  write();
  return { ok: true };
}

function userCanBind(userId: string, mailboxId: string, profile: TokenProfile): boolean {
  return levelAllows(mailboxLevelFor(userId, mailboxId), profileNeedsLevel(profile));
}

export function createNamedToken(
  userId: string,
  input: Record<string, unknown>,
): { ok: true; token: { id: string; name: string; profile: TokenProfile; mailboxIds: string[]; createdAt: string; secret: string } } | { ok: false; status: number; error: string; message: string } {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 64) return { ok: false, status: 400, error: "invalid_request", message: "请填写不超过 64 字的令牌名称" };
  if (!isTokenProfile(input.profile)) return { ok: false, status: 400, error: "invalid_profile", message: "profile 只能是只读、可草稿或可整理" };
  if (!Array.isArray(input.mailboxIds) || input.mailboxIds.length === 0 || input.mailboxIds.some((item) => typeof item !== "string")) {
    return { ok: false, status: 400, error: "invalid_request", message: "请至少绑定一只邮箱" };
  }
  const mailboxIds = [...new Set(input.mailboxIds as string[])];
  for (const mailboxId of mailboxIds) {
    if (!connectionOwner(mailboxId)) return { ok: false, status: 400, error: "unknown_mailbox", message: "绑定的邮箱不存在" };
    if (!userCanBind(userId, mailboxId, input.profile)) {
      return { ok: false, status: 403, error: "mailbox_forbidden", message: "你没有该邮箱上这个 profile 需要的权限" };
    }
  }
  const secret = `nxi_${randomBytes(32).toString("base64url")}`;
  const id = `tok_${randomBytes(12).toString("hex")}`;
  const createdAt = new Date().toISOString();
  db.prepare(
    "INSERT INTO access_tokens (id, user_id, name, profile, mailbox_ids, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, userId, name, input.profile, JSON.stringify(mailboxIds), hash(secret), createdAt);
  return { ok: true, token: { id, name, profile: input.profile, mailboxIds, createdAt, secret } };
}

export function listNamedTokens(userId: string): Array<{ id: string; name: string; profile: string; mailboxIds: string[]; createdAt: string }> {
  if (!db) return [];
  const rows = db.prepare(
    "SELECT id, name, profile, mailbox_ids, created_at FROM access_tokens WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC",
  ).all(userId) as Array<{ id: string; name: string; profile: string; mailbox_ids: string; created_at: string }>;
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    profile: row.profile,
    mailboxIds: JSON.parse(row.mailbox_ids) as string[],
    createdAt: row.created_at,
  }));
}

export function revokeNamedToken(userId: string, tokenId: string): boolean {
  if (!db) return false;
  const result = db.prepare(
    "UPDATE access_tokens SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL",
  ).run(new Date().toISOString(), tokenId, userId);
  return result.changes === 1;
}

export function memberMatrix(userId: string): {
  me: { id: string; email: string; role: MemberRole };
  canEdit: boolean;
  members: Array<{ id: string; email: string; role: MemberRole }>;
  mailboxes: ConnectionRecord[];
  grants: Array<{ userId: string; mailboxId: string; level: MailboxLevel }>;
} {
  const members = (db!.prepare("SELECT id, email, role FROM users ORDER BY created_at, email").all() as Array<{ id: string; email: string; role: string }>).map((row) => ({
    id: row.id,
    email: row.email,
    role: (isMemberRole(row.role) ? row.role : "member") as MemberRole,
  }));
  const me = members.find((member) => member.id === userId) ?? { id: userId, email: userEmail(userId), role: "member" as MemberRole };
  const grants = (db!.prepare("SELECT user_id, mailbox_id, level FROM mailbox_grants").all() as Array<{ user_id: string; mailbox_id: string; level: string }>)
    .filter((row) => isMailboxLevel(row.level) && row.level !== "none")
    .map((row) => ({ userId: row.user_id, mailboxId: row.mailbox_id, level: row.level as MailboxLevel }));
  return { me, canEdit: me.role === "admin", members, mailboxes: listConnections(), grants };
}

export function setMemberRole(
  actorId: string,
  targetId: string,
  role: unknown,
): { ok: true } | { ok: false; status: number; error: string; message: string } {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  if (!isAdmin(actorId)) return { ok: false, status: 403, error: "forbidden", message: "只有管理员可以修改成员角色" };
  if (!isMemberRole(role)) return { ok: false, status: 400, error: "invalid_role", message: "角色只能是成员、审批人或管理员" };
  const current = db.prepare("SELECT role FROM users WHERE id=?").get(targetId) as { role: string } | undefined;
  if (!current) return { ok: false, status: 404, error: "not_found", message: "成员不存在" };
  if (current.role === "admin" && role !== "admin") {
    const admins = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='admin'").get() as { count: number };
    if (admins.count <= 1) return { ok: false, status: 400, error: "last_admin", message: "至少保留一名管理员" };
  }
  db.prepare("UPDATE users SET role=? WHERE id=?").run(role, targetId);
  return { ok: true };
}

export function setMailboxGrant(
  actorId: string,
  input: Record<string, unknown>,
): { ok: true } | { ok: false; status: number; error: string; message: string } {
  if (!db) return { ok: false, status: 503, error: "unavailable", message: "账号库不可用" };
  if (!isAdmin(actorId)) return { ok: false, status: 403, error: "forbidden", message: "只有管理员可以修改邮箱矩阵" };
  const userId = typeof input.userId === "string" ? input.userId : "";
  const mailboxId = typeof input.mailboxId === "string" ? input.mailboxId : "";
  if (!isMailboxLevel(input.level)) return { ok: false, status: 400, error: "invalid_level", message: "格子只能是无、读、草稿、整理或确认" };
  const member = db.prepare("SELECT id FROM users WHERE id=?").get(userId);
  if (!member) return { ok: false, status: 404, error: "not_found", message: "成员不存在" };
  const owner = connectionOwner(mailboxId);
  if (!owner) return { ok: false, status: 404, error: "not_found", message: "邮箱连接不存在" };
  if (owner === userId) return { ok: false, status: 400, error: "owner_level", message: "邮箱所有者始终可以确认自己的邮箱" };
  if (input.level === "none") db.prepare("DELETE FROM mailbox_grants WHERE user_id=? AND mailbox_id=?").run(userId, mailboxId);
  else {
    db.prepare(
      "INSERT INTO mailbox_grants (user_id, mailbox_id, level) VALUES (?, ?, ?) ON CONFLICT(user_id, mailbox_id) DO UPDATE SET level=excluded.level",
    ).run(userId, mailboxId, input.level);
  }
  emitMailboxGrantChanged({ userId, mailboxId, level: input.level });
  return { ok: true };
}

function parseMobileDeviceInput(
  input: Record<string, unknown>,
): { ok: true; deviceName: string | null; platform: MobilePlatform } | { ok: false; message: string } {
  let deviceName: string | null = null;
  if (input.deviceName !== undefined && input.deviceName !== null) {
    if (typeof input.deviceName !== "string") {
      return { ok: false, message: "deviceName 必须是字符串" };
    }
    const trimmed = input.deviceName.trim();
    if (trimmed.length > 64) {
      return { ok: false, message: "设备名称不能超过 64 个字符" };
    }
    deviceName = trimmed || null;
  }
  let platform: MobilePlatform = "other";
  if (input.platform !== undefined && input.platform !== null && input.platform !== "") {
    if (typeof input.platform !== "string" || !MOBILE_PLATFORMS.has(input.platform as MobilePlatform)) {
      return { ok: false, message: "platform 必须是 ios、android 或 other" };
    }
    platform = input.platform as MobilePlatform;
  }
  return { ok: true, deviceName, platform };
}

function createMobileSessionRow(
  userId: string,
  deviceName: string | null,
  platform: MobilePlatform,
): { sessionToken: string; sessionId: string; expiresAt: number } {
  const sessionToken = `nxs_${randomBytes(32).toString("base64url")}`;
  const sessionId = `sess_${randomBytes(12).toString("hex")}`;
  const nowMs = Date.now();
  const expiresAt = nowMs + MOBILE_SESSION_TTL_MS;
  db!.prepare(
    "INSERT INTO sessions (token_hash,user_id,expires_at,client_type,session_id,device_name,platform,created_at,last_seen_at) VALUES (?,?,?,'mobile',?,?,?,?,?)",
  ).run(hash(sessionToken), userId, expiresAt, sessionId, deviceName, platform, new Date(nowMs).toISOString(), nowMs);
  return { sessionToken, sessionId, expiresAt };
}

function listUserSessions(userId: string, currentTokenHash: string): MobileSessionInfo[] {
  if (!db) return [];
  const nowMs = Date.now();
  const rows = db.prepare(
    `SELECT token_hash AS tokenHash, session_id AS sessionId, client_type AS clientType,
            device_name AS deviceName, platform, created_at AS createdAt,
            last_seen_at AS lastSeenAt, expires_at AS expiresAt
     FROM sessions
     WHERE user_id=? AND expires_at>?
     ORDER BY COALESCE(last_seen_at, 0) DESC, expires_at DESC`,
  ).all(userId, nowMs) as Array<{
    tokenHash: string;
    sessionId: string | null;
    clientType: string;
    deviceName: string | null;
    platform: string;
    createdAt: string | null;
    lastSeenAt: number | null;
    expiresAt: number;
  }>;
  return rows.map((row) => {
    let sessionId = row.sessionId ?? "";
    if (!sessionId) {
      sessionId = `sess_${randomBytes(12).toString("hex")}`;
      db!.prepare("UPDATE sessions SET session_id=? WHERE token_hash=?").run(sessionId, row.tokenHash);
    }
    const clientType = row.clientType === "mobile" ? "mobile" : "web";
    const platform: SessionPlatform =
      row.platform === "ios" || row.platform === "android" || row.platform === "other" || row.platform === "web"
        ? row.platform
        : clientType === "mobile"
          ? "other"
          : "web";
    return {
      sessionId,
      clientType,
      deviceName: row.deviceName ?? null,
      platform,
      createdAt: row.createdAt ?? null,
      lastSeenAt: row.lastSeenAt ?? null,
      expiresAt: row.expiresAt,
      current: row.tokenHash === currentTokenHash,
    };
  });
}

function requireHumanSessionContext(
  req: IncomingMessage,
  res: ServerResponse,
  requiredClient?: "web" | "mobile",
): SessionContext | null {
  if (hasBearerAuth(req)) {
    json(res, 403, { ok: false, error: "session_required", message: "仅允许登录会话访问" });
    return null;
  }
  const ctx = currentSessionContext(req);
  if (!ctx) {
    json(res, 401, { ok: false, error: "unauthorized" });
    return null;
  }
  if (requiredClient && ctx.clientType !== requiredClient) {
    json(res, 403, { ok: false, error: "session_required", message: "当前会话类型无权执行此操作" });
    return null;
  }
  return ctx;
}

function constantTimeChallengeMatch(codeVerifier: string, expectedChallenge: string): boolean {
  if (!PKCE_CHALLENGE_RE.test(codeVerifier)) return false;
  const computed = Buffer.from(createHash("sha256").update(codeVerifier).digest("base64url"), "utf8");
  const expected = Buffer.from(expectedChallenge, "utf8");
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

export async function accountRoutes(req: IncomingMessage, res: ServerResponse, providers: ProviderRegistry): Promise<boolean> {
  if (!req.url?.startsWith("/api/auth/") && !req.url?.startsWith("/api/account/")) return false;
  const path = new URL(req.url, "http://localhost").pathname;
  if (
    path === "/api/account/send-policy" ||
    path === "/api/account/webhooks" ||
    path.startsWith("/api/account/webhooks/")
  )
    return false;
  try {
    if (isCrossSiteMutation(req)) {
      return json(res, 403, { error: "csrf_blocked", message: "拒绝跨站修改请求" }), true;
    }
    const ip = clientIp(req);
    const rateLimited = (retryAfterSec: number) => {
      res.setHeader("retry-after", String(retryAfterSec));
      return json(res, 429, { error: "rate_limited", message: "请求过于频繁，请稍后再试" }), true;
    };
    const signupOpen = isSignupOpen();
    const testMode = isTestSignupMode();
    const requireVerification = isEmailVerificationRequired();
    if (path === "/api/auth/status" && req.method === "GET") {
      const user = currentUser(req);
      const ownedCount = user ? (db!.prepare("SELECT (SELECT COUNT(*) FROM user_mailboxes WHERE user_id=?) + (SELECT COUNT(*) FROM user_oauth_connections WHERE user_id=?) AS count").get(user.id, user.id) as { count: number }).count : 0;
      return json(res, 200, { enabled: signupOpen, authenticated: !!user, user: user ? { email: user.email, verified: user.verified, laterConnect: user.laterConnect, hasMailboxes: ownedCount > 0, role: user.role } : null, requireVerification }), true;
    }
    if (path === "/api/auth/signup" && req.method === "POST") {
      if (!signupOpen || !db) return json(res, 404, { error: "not_found" }), true;
      const limit = authRateLimiter.check(`signup:ip:${ip}`, 20, 60 * 60 * 1000);
      if (!limit.allowed) return rateLimited(limit.retryAfterSec);
      const input = await body(req);
      const email = String(input.email ?? "").trim().toLowerCase();
      const password = String(input.password ?? "");
      if (input.terms !== true || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8) return json(res, 400, { error: "请检查邮箱、至少 8 位密码并勾选条款" }), true;
      const exists = db.prepare("SELECT id FROM users WHERE email=?").get(email);
      if (exists) return json(res, 409, { error: "该邮箱已注册，请登录或找回密码" }), true;
      if (requireVerification && !testMode && !readSystemSmtpConfig()) return json(res, 503, { error: "verification_mail_unavailable", message: "系统验证邮件通道未配置，请联系管理员完成 SMTP 配置" }), true;
      const id = randomBytes(16).toString("hex");
      const passwordDigest = await passwordHash(password);
      db.transaction(() => {
        const users = db!.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
        db!.prepare("INSERT INTO users (id,email,password_hash,verified,created_at,role) VALUES (?,?,?,?,?,?)").run(id, email, passwordDigest, requireVerification ? 0 : 1, new Date().toISOString(), users.count === 0 ? "admin" : "member");
      }).immediate();
      if (!requireVerification) {
        setSession(res, id);
        return json(res, 201, { ok: true, requiresVerification: false }), true;
      }
      const code = issueToken(id, "verify");
      if (testMode) return json(res, 201, { ok: true, requiresVerification: true, testCode: code }), true;
      try {
        await deliverSystemMail(email, "Nx Inbox 邮箱验证", `你的 Nx Inbox 验证码是 ${code}，30 分钟内有效。请勿泄露给他人。`);
      } catch {
        db.transaction(() => {
          db!.prepare("DELETE FROM users WHERE id=?").run(id);
          db!.prepare("DELETE FROM one_time_tokens WHERE user_id=? AND purpose='verify'").run(id);
          db!.prepare(`UPDATE users SET role='admin'
            WHERE id=(SELECT id FROM users ORDER BY created_at,rowid LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM users WHERE role='admin')`).run();
        }).immediate();
        return json(res, 503, { error: "verification_mail_unavailable", message: "验证邮件发送失败，请稍后重试" }), true;
      }
      return json(res, 201, { ok: true, requiresVerification: true }), true;
    }
    if (path === "/api/auth/login" && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`login:ip:${ip}`, 30, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const input = await body(req);
      const email = String(input.email ?? "").trim().toLowerCase();
      const emailLimit = authRateLimiter.check(`login:email:${email}`, 12, 15 * 60 * 1000);
      if (!emailLimit.allowed) return rateLimited(emailLimit.retryAfterSec);
      const row = db?.prepare("SELECT id,email,password_hash,verified FROM users WHERE email=?").get(email) as { id: string; email: string; password_hash: string; verified: number } | undefined;
      if (!row || !(await verifyPassword(String(input.password ?? ""), row.password_hash))) return json(res, 401, { error: "账号或密码不正确" }), true;
      if (!row.verified) return json(res, 401, { error: "账号或密码不正确" }), true;
      setSession(res, row.id);
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/auth/verify" && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`verify:ip:${ip}`, 20, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const input = await body(req);
      const email = String(input.email ?? "").trim().toLowerCase();
      const code = String(input.code ?? "");
      const row = db?.prepare("SELECT id FROM users WHERE email=?").get(email) as { id: string } | undefined;
      const valid = row && db!.prepare("SELECT token_hash FROM one_time_tokens WHERE user_id=? AND purpose='verify' AND expires_at>? ORDER BY expires_at DESC LIMIT 1").get(row.id, Date.now()) as { token_hash: string } | undefined;
      if (!row || !valid || valid.token_hash !== hash(code)) {
        if (row && valid && codeAttemptTracker.recordFailure(`verify:${row.id}`, 5)) {
          db!.prepare("DELETE FROM one_time_tokens WHERE user_id=? AND purpose='verify'").run(row.id);
        }
        return json(res, 400, { error: "验证码无效或已过期" }), true;
      }
      codeAttemptTracker.clearKey(`verify:${row.id}`);
      db!.prepare("UPDATE users SET verified=1 WHERE id=?").run(row.id);
      db!.prepare("DELETE FROM one_time_tokens WHERE user_id=? AND purpose='verify'").run(row.id);
      setSession(res, row.id);
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/auth/verify/resend" && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`verify_resend:ip:${ip}`, 10, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const input = await body(req);
      const email = String(input.email ?? "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return json(res, 400, { error: "请检查邮箱格式" }), true;
      }
      const emailLimit = authRateLimiter.check(`verify_resend:email:${email}`, 5, 15 * 60 * 1000);
      if (!emailLimit.allowed) return rateLimited(emailLimit.retryAfterSec);
      if (!testMode && !readSystemSmtpConfig()) {
        return json(res, 503, { error: "verification_mail_unavailable", message: "系统验证邮件通道未配置，请联系管理员完成 SMTP 配置" }), true;
      }
      const row = db?.prepare("SELECT id, verified FROM users WHERE email=?").get(email) as
        | { id: string; verified: number }
        | undefined;
      let code: string | undefined;
      if (row && !row.verified) {
        const nextCode = String(randomBytes(4).readUInt32BE() % 1000000).padStart(6, "0");
        if (!testMode) {
          try {
            await deliverSystemMail(
              email,
              "Nx Inbox 邮箱验证",
              `你的 Nx Inbox 验证码是 ${nextCode}，30 分钟内有效。请勿泄露给他人。`,
            );
          } catch {
            return json(res, 503, { error: "verification_mail_unavailable", message: "验证邮件发送失败，请稍后重试" }), true;
          }
        }
        codeAttemptTracker.clearKey(`verify:${row.id}`);
        db!.transaction(() => {
          db!.prepare("DELETE FROM one_time_tokens WHERE user_id=? AND purpose='verify'").run(row.id);
          db!.prepare("INSERT INTO one_time_tokens (token_hash,user_id,purpose,expires_at) VALUES (?,?,?,?)").run(
            hash(nextCode),
            row.id,
            "verify",
            Date.now() + 30 * 60 * 1000,
          );
        }).immediate();
        code = nextCode;
      }
      return json(res, 200, {
        ok: true,
        message: "如该邮箱尚未完成验证，将重新发送验证码",
        ...(testMode && code ? { testCode: code } : {}),
      }), true;
    }
    if (path === "/api/auth/forgot" && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`forgot:ip:${ip}`, 10, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const input = await body(req);
      const email = String(input.email ?? "").trim().toLowerCase();
      const emailLimit = authRateLimiter.check(`forgot:email:${email}`, 5, 15 * 60 * 1000);
      if (!emailLimit.allowed) return rateLimited(emailLimit.retryAfterSec);
      const row = db?.prepare("SELECT id FROM users WHERE email=?").get(email) as { id: string } | undefined;
      const code = row ? issueToken(row.id, "reset") : String(randomBytes(4).readUInt32BE() % 1000000).padStart(6, "0");
      if (row) codeAttemptTracker.clearKey(`reset:${row.id}`);
      if (row && !testMode) {
        await deliverSystemMail(email, "Nx Inbox 密码重置", `你的 Nx Inbox 密码重置验证码是 ${code}，30 分钟内有效。如非本人操作请忽略本邮件。`).catch(() => undefined);
      }
      return json(res, 200, { ok: true, message: "如该邮箱已注册，将收到重置指引", ...(testMode ? { testCode: code } : {}) }), true;
    }
    if (path === "/api/auth/reset" && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`reset:ip:${ip}`, 20, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const input = await body(req);
      const email = String(input.email ?? "").trim().toLowerCase();
      const row = db?.prepare("SELECT id FROM users WHERE email=?").get(email) as { id: string } | undefined;
      const code = String(input.code ?? "");
      const valid = row && db!.prepare("SELECT token_hash FROM one_time_tokens WHERE user_id=? AND purpose='reset' AND expires_at>? ORDER BY expires_at DESC LIMIT 1").get(row.id, Date.now()) as { token_hash: string } | undefined;
      if (!row || !valid || valid.token_hash !== hash(code) || String(input.password ?? "").length < 8) {
        if (row && valid && valid.token_hash !== hash(code) && codeAttemptTracker.recordFailure(`reset:${row.id}`, 5)) {
          db!.prepare("DELETE FROM one_time_tokens WHERE user_id=? AND purpose='reset'").run(row.id);
        }
        return json(res, 400, { error: "重置请求无效或已过期" }), true;
      }
      codeAttemptTracker.clearKey(`reset:${row.id}`);
      const nextDigest = await passwordHash(String(input.password));
      const revokedAt = new Date().toISOString();
      db!.transaction(() => {
        db!.prepare("UPDATE users SET password_hash=?, verified=1 WHERE id=?").run(nextDigest, row.id);
        db!.prepare("DELETE FROM sessions WHERE user_id=?").run(row.id);
        db!.prepare("DELETE FROM one_time_tokens WHERE user_id=?").run(row.id);
        db!.prepare("DELETE FROM user_api_tokens WHERE user_id=?").run(row.id);
        db!.prepare("UPDATE access_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").run(revokedAt, row.id);
      }).immediate();
      emitSessionRevoked({ userId: row.id, all: true });
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/auth/logout" && req.method === "POST") {
      const token = parseCookies(req)[cookieName];
      if (token) {
        const tokenHash = hash(token);
        const existing = db?.prepare("SELECT user_id, session_id FROM sessions WHERE token_hash=?").get(tokenHash) as
          | { user_id: string; session_id: string | null }
          | undefined;
        db?.prepare("DELETE FROM sessions WHERE token_hash=?").run(tokenHash);
        if (existing) {
          emitSessionRevoked({
            userId: existing.user_id,
            ...(existing.session_id ? { sessionId: existing.session_id } : {}),
            tokenHash,
          });
        }
      }
      res.setHeader("set-cookie", `${cookieName}=; ${sessionCookieAttributes("0")}`);
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/auth/mobile/login" && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`login:ip:${ip}`, 30, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      if (!db) return json(res, 503, { ok: false, error: "unavailable", message: "账号库不可用" }), true;
      const input = await body(req);
      const email = String(input.email ?? "").trim().toLowerCase();
      const emailLimit = authRateLimiter.check(`login:email:${email}`, 12, 15 * 60 * 1000);
      if (!emailLimit.allowed) return rateLimited(emailLimit.retryAfterSec);
      const device = parseMobileDeviceInput(input);
      if (!device.ok) return json(res, 400, { ok: false, error: "invalid_request", message: device.message }), true;
      const row = db.prepare("SELECT id,email,password_hash,verified,role FROM users WHERE email=?").get(email) as
        | { id: string; email: string; password_hash: string; verified: number; role: string }
        | undefined;
      if (!row || !(await verifyPassword(String(input.password ?? ""), row.password_hash))) {
        return json(res, 401, { ok: false, error: "账号或密码不正确" }), true;
      }
      if (!row.verified) return json(res, 401, { ok: false, error: "账号或密码不正确" }), true;
      const session = createMobileSessionRow(row.id, device.deviceName, device.platform);
      return json(res, 200, {
        ok: true,
        ...session,
        user: {
          id: row.id,
          email: row.email,
          role: isMemberRole(row.role) ? row.role : "member",
        },
      }), true;
    }
    if (path === "/api/auth/mobile/pair/exchange" && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`pair:ip:${ip}`, 15, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      if (!db) return json(res, 503, { ok: false, error: "unavailable", message: "账号库不可用" }), true;
      const input = await body(req);
      const code = typeof input.code === "string" ? input.code.trim() : "";
      if (!code) return json(res, 400, { ok: false, error: "invalid_request", message: "缺少配对码" }), true;
      const device = parseMobileDeviceInput(input);
      if (!device.ok) return json(res, 400, { ok: false, error: "invalid_request", message: device.message }), true;
      const nowMs = Date.now();
      const codeDigest = hash(code);
      const exchanged = db.transaction(() => {
        const tokenRow = db!.prepare(
          "SELECT user_id FROM one_time_tokens WHERE token_hash=? AND purpose='mobile_pair' AND expires_at>?",
        ).get(codeDigest, nowMs) as { user_id: string } | undefined;
        if (!tokenRow) {
          return { ok: false as const, status: 401, error: "invalid_pair_code", message: "配对码无效或已过期" };
        }
        const deleted = db!.prepare(
          "DELETE FROM one_time_tokens WHERE token_hash=? AND purpose='mobile_pair'",
        ).run(codeDigest);
        if (deleted.changes !== 1) {
          return { ok: false as const, status: 401, error: "invalid_pair_code", message: "配对码无效或已过期" };
        }
        const userRow = db!.prepare("SELECT id, email, verified, role FROM users WHERE id=?").get(tokenRow.user_id) as
          | { id: string; email: string; verified: number; role: string }
          | undefined;
        if (!userRow || (requireVerification && !userRow.verified)) {
          return { ok: false as const, status: 401, error: "unauthorized", message: "账号不可用或未验证" };
        }
        const session = createMobileSessionRow(userRow.id, device.deviceName, device.platform);
        return {
          ok: true as const,
          ...session,
          user: {
            id: userRow.id,
            email: userRow.email,
            role: isMemberRole(userRow.role) ? userRow.role : "member",
          },
        };
      }).immediate();
      if (!exchanged.ok) {
        return json(res, exchanged.status, { ok: false, error: exchanged.error, message: exchanged.message }), true;
      }
      return json(res, 200, exchanged), true;
    }
    if (path === "/api/auth/mobile/refresh" && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`mobile_refresh:ip:${ip}`, 30, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const sessionCtx = requireHumanSessionContext(req, res, "mobile");
      if (!sessionCtx) return true;
      const newToken = `nxs_${randomBytes(32).toString("base64url")}`;
      const nowMs = Date.now();
      const expiresAt = nowMs + MOBILE_SESSION_TTL_MS;
      const graceExpiresAt = nowMs + MOBILE_GRACE_MS;
      const nextTokenHash = hash(newToken);
      const updated = db!.prepare(
        `UPDATE sessions
         SET token_hash=?, expires_at=?, grace_token_hash=?, grace_expires_at=?, last_seen_at=?
         WHERE token_hash=? AND client_type='mobile'`,
      ).run(nextTokenHash, expiresAt, sessionCtx.tokenHash, graceExpiresAt, nowMs, sessionCtx.tokenHash);
      if (updated.changes !== 1) return json(res, 401, { ok: false, error: "unauthorized" }), true;
      emitSessionRotated({
        userId: sessionCtx.user.id,
        sessionId: sessionCtx.sessionId,
        oldTokenHash: sessionCtx.tokenHash,
        newTokenHash: nextTokenHash,
      });
      return json(res, 200, { ok: true, sessionToken: newToken, sessionId: sessionCtx.sessionId, expiresAt }), true;
    }
    if (path === "/api/auth/mobile/pair" && req.method === "POST") {
      const sessionCtx = requireHumanSessionContext(req, res, "web");
      if (!sessionCtx) return true;
      if (requireVerification && !sessionCtx.user.verified) {
        return json(res, 401, { ok: false, error: "unauthorized" }), true;
      }
      const userLimit = authRateLimiter.check(`pair:user:${sessionCtx.user.id}`, 10, 15 * 60 * 1000);
      if (!userLimit.allowed) return rateLimited(userLimit.retryAfterSec);
      const code = randomBytes(32).toString("base64url");
      const expiresAt = Date.now() + MOBILE_PAIR_TTL_MS;
      db!.prepare("INSERT INTO one_time_tokens (token_hash,user_id,purpose,expires_at) VALUES (?,?,?,?)").run(
        hash(code),
        sessionCtx.user.id,
        "mobile_pair",
        expiresAt,
      );
      const serverBase = requestServerBaseUrl(req);
      const uri = `nxinbox://pair?${new URLSearchParams({ server: serverBase, code })}`;
      return json(res, 201, { ok: true, code, expiresAt, uri }), true;
    }
    if (path === "/api/auth/mobile/logout" && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`mobile_logout:ip:${ip}`, 30, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const sessionCtx = requireHumanSessionContext(req, res, "mobile");
      if (!sessionCtx) return true;
      db!.prepare("DELETE FROM sessions WHERE token_hash=? AND client_type='mobile'").run(sessionCtx.tokenHash);
      emitSessionRevoked({ userId: sessionCtx.user.id, sessionId: sessionCtx.sessionId, tokenHash: sessionCtx.tokenHash });
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/account/mcp-direct-send" && req.method === "GET") {
      const sessionCtx = requireHumanSessionContext(req, res);
      if (!sessionCtx) return true;
      if (requireVerification && !sessionCtx.user.verified) return json(res, 401, { error: "unauthorized" }), true;
      const mcpDirectSend = isMcpDirectSendEnabled(sessionCtx.user.id);
      return json(res, 200, {
        mcpDirectSend,
        scopes: mcpDirectSend ? ["read", "draft", "organize", "send"] : ["read", "draft", "organize"],
      }), true;
    }
    if (path === "/api/account/mcp-direct-send" && req.method === "POST") {
      const sessionCtx = requireHumanSessionContext(req, res);
      if (!sessionCtx) return true;
      if (requireVerification && !sessionCtx.user.verified) return json(res, 401, { error: "unauthorized" }), true;
      const input = await body(req);
      const updated = setMcpDirectSendEnabled(sessionCtx.user.id, input.enabled);
      if (!updated.ok) return json(res, updated.status, { error: updated.error, message: updated.message }), true;
      return json(res, 200, updated), true;
    }
    if (path === "/api/account/sessions" && req.method === "GET") {
      const ipLimit = authRateLimiter.check(`sessions:ip:${ip}`, 60, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const sessionCtx = requireHumanSessionContext(req, res);
      if (!sessionCtx) return true;
      return json(res, 200, { sessions: listUserSessions(sessionCtx.user.id, sessionCtx.tokenHash) }), true;
    }
    const revokeSessionMatch = path.match(/^\/api\/account\/sessions\/([^/]+)$/);
    if (revokeSessionMatch && req.method === "DELETE") {
      const ipLimit = authRateLimiter.check(`sessions:ip:${ip}`, 60, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const sessionCtx = requireHumanSessionContext(req, res);
      if (!sessionCtx) return true;
      const targetSessionId = decodeURIComponent(revokeSessionMatch[1]);
      const target = db!.prepare("SELECT token_hash FROM sessions WHERE session_id=? AND user_id=?").get(targetSessionId, sessionCtx.user.id) as
        | { token_hash: string }
        | undefined;
      if (!target) return json(res, 404, { ok: false, error: "not_found", message: "会话不存在" }), true;
      const deleted = db!.prepare("DELETE FROM sessions WHERE session_id=? AND user_id=?").run(targetSessionId, sessionCtx.user.id);
      if (deleted.changes !== 1) return json(res, 404, { ok: false, error: "not_found", message: "会话不存在" }), true;
      emitSessionRevoked({ userId: sessionCtx.user.id, sessionId: targetSessionId, tokenHash: target.token_hash });
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/account/oauth/microsoft/callback" && req.method === "GET") {
      const params = new URL(req.url ?? "", "http://localhost").searchParams;
      const code = params.get("code") ?? "";
      const state = params.get("state") ?? "";
      const peeked = oauthStateStore.peek(state);
      if (peeked?.client === "mobile") {
        const taken = oauthStateStore.takeByState(state);
        if (!taken || taken.provider !== "microsoft" || !taken.codeChallenge) {
          mobileOAuthRedirect(res, "state_invalid", "microsoft");
          return true;
        }
        const providerLabel = taken.tenant === "consumers" ? "outlook" : "microsoft";
        if (!code) {
          mobileOAuthRedirect(res, "failed", providerLabel);
          return true;
        }
        const handoff = oauthHandoffStore.issue({
          userId: taken.userId,
          provider: taken.provider,
          tenant: taken.tenant,
          authCode: code,
          codeChallenge: taken.codeChallenge,
        });
        mobileOAuthRedirect(res, "handoff", providerLabel, handoff);
        return true;
      }
      const webUser = currentUser(req);
      if (!webUser) return json(res, 401, { error: "unauthorized" }), true;
      const taken = oauthStateStore.take(state, webUser.id);
      if (!taken || taken.provider !== "microsoft") {
        oauthRedirect(res, "state_invalid", "microsoft");
        return true;
      }
      const providerLabel = taken.tenant === "consumers" ? "outlook" : "microsoft";
      const config = graphOAuthConfig();
      if (!config) return json(res, 503, { error: "oauth_not_configured", message: "本站尚未配置 Microsoft 365 应用" }), true;
      if (!code) {
        oauthRedirect(res, "failed", providerLabel);
        return true;
      }
      const exchange = await exchangeGraphToken(config, code, taken.tenant);
      if (!exchange) {
        oauthRedirect(res, "failed", providerLabel);
        return true;
      }
      const address = await graphProfileAddress(exchange.accessToken);
      if (!address) {
        oauthRedirect(res, "failed", providerLabel);
        return true;
      }
      saveOAuthConnection(webUser.id, "microsoft", address, exchange.refreshToken, exchange.scope, taken.tenant);
      oauthRedirect(res, "connected", providerLabel);
      return true;
    }
    if (path === "/api/account/oauth/google/callback" && req.method === "GET") {
      const params = new URL(req.url ?? "", "http://localhost").searchParams;
      const code = params.get("code") ?? "";
      const state = params.get("state") ?? "";
      const peeked = oauthStateStore.peek(state);
      if (peeked?.client === "mobile") {
        const taken = oauthStateStore.takeByState(state);
        if (!taken || taken.provider !== "google" || !taken.codeChallenge) {
          mobileOAuthRedirect(res, "state_invalid", "google");
          return true;
        }
        if (!code) {
          mobileOAuthRedirect(res, "failed", "google");
          return true;
        }
        const handoff = oauthHandoffStore.issue({
          userId: taken.userId,
          provider: taken.provider,
          tenant: taken.tenant,
          authCode: code,
          codeChallenge: taken.codeChallenge,
        });
        mobileOAuthRedirect(res, "handoff", "google", handoff);
        return true;
      }
      const webUser = currentUser(req);
      if (!webUser) return json(res, 401, { error: "unauthorized" }), true;
      const taken = oauthStateStore.take(state, webUser.id);
      if (!taken || taken.provider !== "google") {
        oauthRedirect(res, "state_invalid", "google");
        return true;
      }
      const config = googleOAuthConfig();
      if (!config) return json(res, 503, { error: "oauth_not_configured", missing: googleOAuthMissing(), message: "本站尚未配置 Google OAuth 应用" }), true;
      if (!code) {
        oauthRedirect(res, "failed", "google");
        return true;
      }
      const exchange = await exchangeGoogleToken(config, code);
      if (!exchange) {
        oauthRedirect(res, "failed", "google");
        return true;
      }
      const address = await googleProfileAddress(exchange.accessToken);
      if (!address) {
        oauthRedirect(res, "failed", "google");
        return true;
      }
      saveOAuthConnection(webUser.id, "google", address, exchange.refreshToken, exchange.scope, "google");
      oauthRedirect(res, "connected", "google");
      return true;
    }
    const oauthStart = path.match(/^\/api\/account\/oauth\/(microsoft|outlook|google)\/start$/);
    if (oauthStart && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`oauth_start:ip:${ip}`, 30, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const sessionCtx = requireHumanSessionContext(req, res);
      if (!sessionCtx) return true;
      const input = await body(req);
      if (input.client !== "mobile") {
        return json(res, 400, { ok: false, error: "invalid_request", message: "client 必须是 mobile" }), true;
      }
      const codeChallenge = typeof input.codeChallenge === "string" ? input.codeChallenge.trim() : "";
      if (!PKCE_CHALLENGE_RE.test(codeChallenge)) {
        return json(res, 400, { ok: false, error: "invalid_code_challenge", message: "codeChallenge 格式无效" }), true;
      }
      const started = startOAuthConnect(sessionCtx.user.id, oauthStart[1] as OAuthProviderName, {
        client: "mobile",
        codeChallenge,
      });
      if (!started.ok) {
        return json(res, started.status, { error: started.error, ...(started.details ?? {}), message: started.message }), true;
      }
      return json(res, started.status, started.value), true;
    }
    const oauthComplete = path.match(/^\/api\/account\/oauth\/(microsoft|outlook|google)\/complete$/);
    if (oauthComplete && req.method === "POST") {
      const ipLimit = authRateLimiter.check(`oauth_complete:ip:${ip}`, 30, 15 * 60 * 1000);
      if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSec);
      const sessionCtx = requireHumanSessionContext(req, res, "mobile");
      if (!sessionCtx) return true;
      const input = await body(req);
      const handoffCode = typeof input.handoff === "string" ? input.handoff : "";
      const codeVerifier = typeof input.codeVerifier === "string" ? input.codeVerifier : "";
      const handoff = oauthHandoffStore.take(handoffCode);
      if (!handoff) {
        return json(res, 403, { ok: false, error: "oauth_handoff_invalid", message: "授权交接码无效或已过期" }), true;
      }
      if (handoff.userId !== sessionCtx.user.id) {
        return json(res, 403, { ok: false, error: "oauth_handoff_forbidden", message: "授权交接码与当前用户不匹配" }), true;
      }
      const requestedProvider = oauthComplete[1] as OAuthProviderName;
      const providerMatches =
        requestedProvider === "google"
          ? handoff.provider === "google"
          : requestedProvider === "outlook"
            ? handoff.provider === "microsoft" && handoff.tenant === "consumers"
            : handoff.provider === "microsoft" && handoff.tenant !== "consumers";
      if (!providerMatches) {
        return json(res, 403, { ok: false, error: "oauth_provider_mismatch", message: "授权提供方不匹配" }), true;
      }
      if (!constantTimeChallengeMatch(codeVerifier, handoff.codeChallenge)) {
        return json(res, 403, { ok: false, error: "pkce_mismatch", message: "PKCE 校验失败" }), true;
      }
      if (handoff.provider === "microsoft") {
        const config = graphOAuthConfig();
        if (!config) return json(res, 503, { error: "oauth_not_configured", message: "本站尚未配置 Microsoft 365 应用" }), true;
        const exchange = await exchangeGraphToken(config, handoff.authCode, handoff.tenant);
        if (!exchange) {
          return json(res, 502, { ok: false, error: "oauth_exchange_failed", message: "Microsoft 授权交换失败" }), true;
        }
        const address = await graphProfileAddress(exchange.accessToken);
        if (!address) {
          return json(res, 502, { ok: false, error: "oauth_profile_failed", message: "无法获取 Microsoft 邮箱地址" }), true;
        }
        saveOAuthConnection(sessionCtx.user.id, "microsoft", address, exchange.refreshToken, exchange.scope, handoff.tenant);
        const providerLabel = handoff.tenant === "consumers" ? "outlook" : "microsoft";
        return json(res, 200, { ok: true, provider: providerLabel, address, status: "connected" }), true;
      }
      const config = googleOAuthConfig();
      if (!config) {
        return json(res, 503, { error: "oauth_not_configured", missing: googleOAuthMissing(), message: "本站尚未配置 Google OAuth 应用" }), true;
      }
      const exchange = await exchangeGoogleToken(config, handoff.authCode);
      if (!exchange) {
        return json(res, 502, { ok: false, error: "oauth_exchange_failed", message: "Google 授权交换失败" }), true;
      }
      const address = await googleProfileAddress(exchange.accessToken);
      if (!address) {
        return json(res, 502, { ok: false, error: "oauth_profile_failed", message: "无法获取 Google 邮箱地址" }), true;
      }
      saveOAuthConnection(sessionCtx.user.id, "google", address, exchange.refreshToken, exchange.scope, "google");
      return json(res, 200, { ok: true, provider: "google", address, status: "connected" }), true;
    }
    const user = currentUser(req);
    if (!user) return json(res, 401, { error: "unauthorized" }), true;
    if (path === "/api/account/connect" && req.method === "POST") {
      const connected = await connectImapMailbox(user.id, await body(req));
      if (!connected.ok) {
        const restError = connected.error === "mailbox_exists" ? connected.error : connected.message;
        return json(res, connected.status, { error: restError, message: connected.message, ...(connected.details ?? {}) }), true;
      }
      return json(res, connected.status, connected.value), true;
    }
    if (path === "/api/account/mailboxes" && req.method === "GET") {
      const listed = listUserMailboxConnections(user.id);
      if (!listed.ok) return json(res, listed.status, { error: listed.error, message: listed.message }), true;
      return json(res, listed.status, {
        mailboxes: listed.value.mailboxes,
        oauth: listed.value.oauth,
        shared: listSharedMailboxConnections(user.id),
      }), true;
    }
    if (path === "/api/account/oauth/status" && req.method === "GET") {
      return json(res, 200, oauthProviderStatus()), true;
    }
    if (oauthStart && req.method === "GET") {
      const started = startOAuthConnect(user.id, oauthStart[1] as OAuthProviderName);
      if (!started.ok) {
        return json(res, started.status, { error: started.error, ...(started.details ?? {}), message: started.message }), true;
      }
      return json(res, started.status, started.value), true;
    }
    const stateMatch = path.match(/^\/api\/account\/mailboxes\/([^/]+)\/state$/);
    if (stateMatch && req.method === "POST") {
      const input = await body(req);
      const updated = setMailboxConnectionEnabled(user.id, decodeURIComponent(stateMatch[1]), input.enabled);
      if (!updated.ok) return json(res, updated.status, { error: updated.error, message: updated.message }), true;
      return json(res, updated.status, updated.value), true;
    }
    const signatureMatch = path.match(/^\/api\/account\/mailboxes\/([^/]+)\/signature$/);
    if (signatureMatch && req.method === "POST") {
      const input = await body(req);
      const updated = setMailboxConnectionSignature(user.id, decodeURIComponent(signatureMatch[1]), input);
      if (!updated.ok) return json(res, updated.status, { error: updated.error, message: updated.message }), true;
      return json(res, updated.status, updated.value), true;
    }
    const revoke = path.match(/^\/api\/account\/mailboxes\/([^/]+)$/);
    if (revoke && req.method === "DELETE") {
      const deleted = deleteMailboxConnection(user.id, decodeURIComponent(revoke[1]));
      if (!deleted.ok) return json(res, deleted.status, { error: deleted.error, message: deleted.message }), true;
      return json(res, deleted.status, { ok: true }), true;
    }
    if (path === "/api/account/later" && req.method === "POST") {
      db!.prepare("UPDATE users SET later_connect=1 WHERE id=?").run(user.id);
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/account/access-config" && req.method === "GET") {
      if (requireVerification && !user.verified) return json(res, 401, { error: "unauthorized" }), true;
      return json(res, 200, accessConfigBody(req, user.id, loadOrIssueAccessToken(user.id))), true;
    }
    if (path === "/api/account/access-config/rotate" && req.method === "POST") {
      if (requireVerification && !user.verified) return json(res, 401, { error: "unauthorized" }), true;
      return json(res, 200, accessConfigBody(req, user.id, rotateAccessToken(user.id))), true;
    }
    if (path === "/api/account/access-tokens" && req.method === "GET") {
      return json(res, 200, { tokens: listNamedTokens(user.id) }), true;
    }
    if (path === "/api/account/access-tokens" && req.method === "POST") {
      const created = createNamedToken(user.id, await body(req));
      if (!created.ok) return json(res, created.status, { error: created.error, message: created.message }), true;
      return json(res, 201, created.token), true;
    }
    const revokeToken = path.match(/^\/api\/account\/access-tokens\/([^/]+)\/revoke$/);
    if (revokeToken && req.method === "POST") {
      const revoked = revokeNamedToken(user.id, decodeURIComponent(revokeToken[1]));
      if (!revoked) return json(res, 404, { error: "not_found", message: "令牌不存在" }), true;
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/account/members" && req.method === "GET") {
      if (!isAdmin(user.id)) {
        return json(res, 403, { ok: false, error: "admin_required", message: "仅超级管理员可查看成员与授权矩阵" }), true;
      }
      return json(res, 200, memberMatrix(user.id)), true;
    }
    const roleMatch = path.match(/^\/api\/account\/members\/([^/]+)\/role$/);
    if (roleMatch && req.method === "POST") {
      const updated = setMemberRole(user.id, decodeURIComponent(roleMatch[1]), (await body(req)).role);
      if (!updated.ok) return json(res, updated.status, { error: updated.error, message: updated.message }), true;
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/account/grants" && req.method === "POST") {
      const updated = setMailboxGrant(user.id, await body(req));
      if (!updated.ok) return json(res, updated.status, { error: updated.error, message: updated.message }), true;
      return json(res, 200, { ok: true }), true;
    }
    return json(res, 404, { error: "not_found" }), true;
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return json(res, 413, { error: error.code, message: error.message }), true;
    }
    return json(res, 400, { error: "请求无法处理" }), true;
  }
}

export function accountIdentity(req: IncomingMessage): AccessIdentity | null {
  const user = currentUser(req);
  if (!user || (isEmailVerificationRequired() && !user.verified)) return null;
  return { actor: user.id, userId: user.id, scopes: new Set(["read", "draft", "organize"]) };
}
