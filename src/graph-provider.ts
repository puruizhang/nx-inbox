import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import addressparser from "nodemailer/lib/addressparser/index.js";
import { calendarInviteFromIcs, isCalendarPart, type CalendarInvite } from "./calendar.js";
import { htmlToText, unsanitizedHtml } from "./html-mail.js";
import {
  ATTACHMENT_BYTE_LIMIT,
  AttachmentTooLargeError,
  MailboxActionError,
  normalizeMessageId,
  parseMessageIdList,
  type AttachmentBytes,
  type AttachmentInfo,
  type FolderRole,
  type Mailbox,
  type Message,
  type MessageSummary,
  type OrganizeAction,
  type OrganizeOptions,
  type OutgoingMail,
  type Provider,
  type SearchOptions,
  type SendTarget,
  type SmtpTransport,
} from "./providers.js";
import { clamavScannerFromEnv, verdictFor, type AttachmentScan } from "./virus-scan.js";

export type GraphEndpoints = {
  authorizeBase: string;
  graphBase: string;
};

export const GRAPH_OAUTH_SCOPE = "offline_access User.Read Mail.ReadWrite Mail.Send";

export const GRAPH_CONNECTION_FAILED = "Microsoft Graph connection failed";
const AUTHORIZATION_LOST_MESSAGE = "Microsoft authorization requires reconnection";

export function defaultGraphEndpoints(tenant = "organizations"): GraphEndpoints {
  const tenantPath = tenant.trim() || "organizations";
  return {
    authorizeBase: `https://login.microsoftonline.com/${tenantPath}/oauth2/v2.0`,
    graphBase: "https://graph.microsoft.com/v1.0",
  };
}

let endpointsOverride: GraphEndpoints | null = null;

export function setGraphEndpointsOverride(endpoints: GraphEndpoints | null): void {
  endpointsOverride = endpoints;
}

export function graphEndpoints(tenant?: string): GraphEndpoints {
  return endpointsOverride ?? defaultGraphEndpoints(tenant);
}

function graphFolderRole(name: string): FolderRole {
  const value = name.trim().toLowerCase();
  if (value === "inbox" || value === "收件箱") return "inbox";
  if (["sent", "sent items", "sent messages", "sent mail", "已发送", "已发送邮件", "已发邮件", "已发送夹"].includes(value))
    return "sent";
  if (["archive", "archives", "归档", "存档"].includes(value)) return "archive";
  if (["junk", "junk email", "junk e-mail", "spam", "垃圾邮件", "垃圾箱", "垃圾夹"].includes(value)) return "junk";
  if (["drafts", "draft", "草稿", "草稿箱", "草稿夹"].includes(value)) return "drafts";
  return "other";
}

function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export type OAuthStateAudience = {
  provider: "microsoft" | "google";
  tenant: string;
  client?: "web" | "mobile";
  codeChallenge?: string;
};

export type OAuthStateEntry = { userId: string; expiresAt: number } & OAuthStateAudience;

type OAuthStateRow = {
  user_id: string;
  provider: string;
  tenant: string;
  client: string | null;
  code_challenge: string | null;
  expires_at: number;
};

export class OAuthStateStore {
  private readonly entries = new Map<string, OAuthStateEntry>();
  private db: Database | null = null;

  constructor(
    private readonly ttlMs = 10 * 60 * 1000,
    public now: () => number = () => Date.now(),
    db?: Database | null,
  ) {
    if (db) this.attachDatabase(db);
  }

  attachDatabase(db: Database | null): void {
    this.db = db;
    if (!db) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_states (
        state_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        tenant TEXT NOT NULL,
        client TEXT,
        code_challenge TEXT,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states (expires_at);
    `);
  }

  private activeDb(): Database | null {
    if (this.db && this.db.open) return this.db;
    return null;
  }

  private rowToEntry(row: OAuthStateRow): OAuthStateEntry {
    return {
      userId: row.user_id,
      expiresAt: row.expires_at,
      provider: row.provider === "google" ? "google" : "microsoft",
      tenant: row.tenant,
      ...(row.client === "mobile" || row.client === "web" ? { client: row.client } : {}),
      ...(row.code_challenge ? { codeChallenge: row.code_challenge } : {}),
    };
  }

  issue(userId: string, audience?: Partial<OAuthStateAudience>): string {
    const nowMs = this.now();
    const state = randomBytes(32).toString("base64url");
    const key = hashState(state);
    const entry: OAuthStateEntry = {
      userId,
      expiresAt: nowMs + this.ttlMs,
      provider: audience?.provider ?? "microsoft",
      tenant: audience?.tenant?.trim() || "organizations",
      ...(audience?.client ? { client: audience.client } : {}),
      ...(audience?.codeChallenge ? { codeChallenge: audience.codeChallenge } : {}),
    };
    const db = this.activeDb();
    if (db) {
      db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").run(nowMs);
      db.prepare(
        `INSERT INTO oauth_states (state_hash, user_id, provider, tenant, client, code_challenge, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        key,
        entry.userId,
        entry.provider,
        entry.tenant,
        entry.client ?? null,
        entry.codeChallenge ?? null,
        entry.expiresAt,
      );
      return state;
    }
    for (const [existingKey, existingEntry] of this.entries) {
      if (existingEntry.expiresAt <= nowMs) this.entries.delete(existingKey);
    }
    this.entries.set(key, entry);
    return state;
  }

  peek(state: string): OAuthStateEntry | null {
    if (!state) return null;
    const key = hashState(state);
    const nowMs = this.now();
    const db = this.activeDb();
    if (db) {
      const row = db
        .prepare("SELECT user_id, provider, tenant, client, code_challenge, expires_at FROM oauth_states WHERE state_hash = ?")
        .get(key) as OAuthStateRow | undefined;
      if (!row) return null;
      if (row.expires_at <= nowMs) {
        db.prepare("DELETE FROM oauth_states WHERE state_hash = ?").run(key);
        return null;
      }
      return this.rowToEntry(row);
    }
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      this.entries.delete(key);
      return null;
    }
    return { ...entry };
  }

  takeByState(state: string): OAuthStateEntry | null {
    if (!state) return null;
    const key = hashState(state);
    const nowMs = this.now();
    const db = this.activeDb();
    if (db) {
      return db
        .transaction((): OAuthStateEntry | null => {
          const row = db
            .prepare("SELECT user_id, provider, tenant, client, code_challenge, expires_at FROM oauth_states WHERE state_hash = ?")
            .get(key) as OAuthStateRow | undefined;
          if (!row) return null;
          const deleted = db.prepare("DELETE FROM oauth_states WHERE state_hash = ?").run(key).changes;
          if (deleted !== 1 || row.expires_at <= nowMs) return null;
          return this.rowToEntry(row);
        })
        .immediate();
    }
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) return null;
    return { ...entry };
  }

  take(state: string, userId: string): OAuthStateAudience | null {
    const entry = this.takeByState(state);
    if (!entry) return null;
    if (entry.userId !== userId) return null;
    return {
      provider: entry.provider,
      tenant: entry.tenant,
      ...(entry.client ? { client: entry.client } : {}),
      ...(entry.codeChallenge ? { codeChallenge: entry.codeChallenge } : {}),
    };
  }

  consume(state: string, userId: string): "ok" | "invalid" {
    return this.take(state, userId) ? "ok" : "invalid";
  }
}

type GraphTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
};

type GraphFolder = {
  id: string;
  displayName?: string;
};

type GraphMessageStub = {
  id: string;
  subject?: string;
  from?: { emailAddress?: { address?: string; name?: string } };
  receivedDateTime?: string;
  isRead?: boolean;
  parentFolderId?: string;
  conversationId?: string;
  body?: { contentType?: string; content?: string };
  flag?: { flagStatus?: string };
};

type GraphAttachment = {
  id?: string;
  name?: string;
  contentType?: string;
  size?: number;
  contentBytes?: string;
};

type GraphMessageFull = GraphMessageStub & {
  toRecipients?: Array<{ emailAddress?: { address?: string } }>;
  attachments?: GraphAttachment[];
  internetMessageId?: string;
  internetMessageHeaders?: Array<{ name?: string; value?: string }>;
};

export type GraphConnection = {
  connectionId: string;
  address: string;
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  endpoints?: GraphEndpoints;
  onRefreshTokenRotated?: (refreshToken: string) => void;
  onAuthorizationLost?: (message: string) => void;
};

type SharedGraphTokenEntry = {
  value: string;
  expiresAt: number;
  refreshTokenHash: string;
  refreshToken: string;
};

const sharedGraphTokens = new Map<string, SharedGraphTokenEntry>();
const sharedGraphRefreshes = new Map<string, Promise<SharedGraphTokenEntry>>();

function graphRefreshFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

function graphRecipients(
  addresses: string[],
): Array<{ emailAddress: { address: string; name?: string } }> {
  const result: Array<{ emailAddress: { address: string; name?: string } }> = [];
  for (const raw of addresses) {
    for (const entry of addressparser(raw)) {
      if (!("address" in entry) || !entry.address) continue;
      const name = entry.name?.trim();
      result.push({
        emailAddress: {
          ...(name ? { name } : {}),
          address: entry.address,
        },
      });
    }
  }
  return result;
}

const GRAPH_INLINE_ATTACHMENT_LIMIT = 3 * 1024 * 1024;
const GRAPH_UPLOAD_CHUNK_BYTES = 3 * 1024 * 1024;

type GraphAttachmentItem = {
  name: string;
  contentType: string;
  content: Buffer;
};

function buildGraphAttachmentItems(mail: OutgoingMail): GraphAttachmentItem[] {
  const items: GraphAttachmentItem[] = (mail.attachments ?? []).map((attachment) => ({
    name: attachment.filename,
    contentType: attachment.contentType,
    content: attachment.content,
  }));
  if (mail.icalendar) {
    items.push({
      name: "reply.ics",
      contentType: "text/calendar; method=REPLY",
      content: Buffer.from(mail.icalendar, "utf8"),
    });
  }
  return items;
}

function toInlineGraphAttachment(item: GraphAttachmentItem): Record<string, string> {
  return {
    "@odata.type": "#microsoft.graph.fileAttachment",
    name: item.name,
    contentType: item.contentType,
    contentBytes: item.content.toString("base64"),
  };
}

export class GraphProvider implements Provider {
  readonly kind = "outlook" as const;
  private readonly connection: GraphConnection;
  private readonly folderNames = new Map<string, string>();

  constructor(connection: GraphConnection) {
    this.connection = connection;
  }

  private tokenCacheKey(): string {
    return `${this.connection.connectionId}:${this.endpoints.authorizeBase}`;
  }

  private get idPrefix(): string {
    return this.connection.connectionId;
  }

  private get endpoints(): GraphEndpoints {
    return this.connection.endpoints ?? graphEndpoints();
  }

  matchesMailbox(mailboxId: string): boolean {
    return mailboxId.startsWith(`${this.idPrefix}-`);
  }

  cacheConnectionId(): string {
    return this.idPrefix;
  }

  cacheVersion(): string {
    return createHash("sha256").update(this.connection.refreshToken).digest("hex").slice(0, 16);
  }

  private async getAccessToken(): Promise<string> {
    const key = this.tokenCacheKey();
    const currentHash = graphRefreshFingerprint(this.connection.refreshToken);
    const cached = sharedGraphTokens.get(key);
    if (
      cached &&
      cached.refreshTokenHash === currentHash &&
      cached.expiresAt > Date.now() + 60_000
    ) {
      return cached.value;
    }
    const flightKey = `${key}:${currentHash}`;
    const existing = sharedGraphRefreshes.get(flightKey);
    if (existing) {
      const entry = await existing;
      if (entry.refreshToken !== this.connection.refreshToken) {
        this.connection.refreshToken = entry.refreshToken;
      }
      return entry.value;
    }
    const pending = this.refreshAccessToken(key, currentHash).finally(() => {
      if (sharedGraphRefreshes.get(flightKey) === pending) {
        sharedGraphRefreshes.delete(flightKey);
      }
    });
    sharedGraphRefreshes.set(flightKey, pending);
    return (await pending).value;
  }

  private invalidateAccessToken(token: string): void {
    const key = this.tokenCacheKey();
    const cached = sharedGraphTokens.get(key);
    if (cached?.value === token) {
      sharedGraphTokens.delete(key);
    }
  }

  private async refreshAccessToken(
    key: string,
    currentHash: string,
  ): Promise<SharedGraphTokenEntry> {
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: this.connection.clientId,
      client_secret: this.connection.clientSecret,
      refresh_token: this.connection.refreshToken,
      scope: GRAPH_OAUTH_SCOPE,
    });
    let response: Response;
    try {
      response = await fetch(`${this.endpoints.authorizeBase}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
    } catch {
      throw new Error(GRAPH_CONNECTION_FAILED);
    }
    if (!response.ok) {
      if (response.status === 400 || response.status === 401) {
        sharedGraphTokens.delete(key);
        this.connection.onAuthorizationLost?.(AUTHORIZATION_LOST_MESSAGE);
      }
      throw new Error(GRAPH_CONNECTION_FAILED);
    }
    const payload = (await response.json()) as GraphTokenResponse;
    if (!payload.access_token) throw new Error(GRAPH_CONNECTION_FAILED);
    let nextRefreshToken = this.connection.refreshToken;
    let nextHash = currentHash;
    if (
      typeof payload.refresh_token === "string" &&
      payload.refresh_token &&
      payload.refresh_token !== this.connection.refreshToken
    ) {
      nextRefreshToken = payload.refresh_token;
      nextHash = graphRefreshFingerprint(payload.refresh_token);
      this.connection.refreshToken = payload.refresh_token;
      this.connection.onRefreshTokenRotated?.(payload.refresh_token);
    }
    const entry: SharedGraphTokenEntry = {
      value: payload.access_token,
      expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000,
      refreshTokenHash: nextHash,
      refreshToken: nextRefreshToken,
    };
    sharedGraphTokens.set(key, entry);
    return entry;
  }

  private async fetchGraph(
    path: string,
    init: {
      method?: "GET" | "POST" | "PATCH" | "DELETE";
      body?: unknown;
      preferText?: boolean;
      definiteNotSentOnAuthError?: boolean;
      definiteNotSentOnNetworkError?: boolean;
      notifyOnAuthLoss?: boolean;
    } = {},
  ): Promise<Response> {
    const method = init.method ?? "GET";
    const notifyOnAuthLoss = init.notifyOnAuthLoss !== false;
    const sendOnce = async (token: string): Promise<Response> => {
      try {
        return await fetch(`${this.endpoints.graphBase}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(init.preferText ? { prefer: 'outlook.body-content-type="Text"' } : {}),
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        });
      } catch {
        throw Object.assign(
          new Error(GRAPH_CONNECTION_FAILED),
          init.definiteNotSentOnNetworkError ? { definiteNotSent: true } : {},
        );
      }
    };
    const acquireToken = async (): Promise<string> => {
      try {
        return await this.getAccessToken();
      } catch (error) {
        throw Object.assign(
          error instanceof Error ? error : new Error(GRAPH_CONNECTION_FAILED),
          init.definiteNotSentOnAuthError ? { definiteNotSent: true } : {},
        );
      }
    };

    let token = await acquireToken();
    let response = await sendOnce(token);
    if (response.status === 401) {
      this.invalidateAccessToken(token);
      token = await acquireToken();
      response = await sendOnce(token);
      if (response.status === 401) {
        if (notifyOnAuthLoss) {
          this.connection.onAuthorizationLost?.(AUTHORIZATION_LOST_MESSAGE);
        }
        throw Object.assign(
          new Error(GRAPH_CONNECTION_FAILED),
          init.definiteNotSentOnAuthError ? { definiteNotSent: true } : {},
        );
      }
    }
    return response;
  }

  private async graphGet(path: string, preferText = true, allowNotFound = false): Promise<unknown> {
    const response = await this.fetchGraph(path, { preferText });
    if (allowNotFound && response.status === 404) return null;
    if (!response.ok) throw new Error(GRAPH_CONNECTION_FAILED);
    return (await response.json()) as unknown;
  }

  private mailboxIdFor(folderId: string): string {
    return `${this.idPrefix}-${Buffer.from(folderId, "utf8").toString("base64url")}`;
  }

  private folderIdFor(mailboxId?: string): string | null {
    if (!mailboxId) return null;
    const encoded = mailboxId.replace(`${this.idPrefix}-`, "");
    try {
      const decoded = Buffer.from(encoded, "base64url").toString("utf8");
      return decoded || null;
    } catch {
      return null;
    }
  }

  private messageIdFor(graphId: string): string {
    return `${this.idPrefix}-msg-${Buffer.from(graphId, "utf8").toString("base64url")}`;
  }

  private graphMessageIdFor(messageId: string): string | null {
    const encoded = messageId.replace(`${this.idPrefix}-msg-`, "");
    if (!encoded || encoded === messageId) return null;
    try {
      const decoded = Buffer.from(encoded, "base64url").toString("utf8");
      return decoded || null;
    } catch {
      return null;
    }
  }

  private async folderDisplayName(folderId: string): Promise<string> {
    const cached = this.folderNames.get(folderId);
    if (cached) return cached;
    if (folderId === "inbox") return "Inbox";
    try {
      const data = (await this.graphGet(
        `/me/mailFolders/${encodeURIComponent(folderId)}?$select=displayName`,
      )) as GraphFolder;
      const name = data.displayName || folderId;
      this.folderNames.set(folderId, name);
      return name;
    } catch {
      return folderId;
    }
  }

  async listMailboxes(): Promise<Mailbox[]> {
    const data = (await this.graphGet("/me/mailFolders?$top=200")) as { value?: GraphFolder[] };
    return (data.value ?? []).map((folder) => {
      this.folderNames.set(folder.id, folder.displayName || folder.id);
      return {
        id: this.mailboxIdFor(folder.id),
        displayName: folder.displayName || folder.id,
        address: this.connection.address,
        provider: "outlook" as const,
        status: "connected" as const,
        connectionId: this.idPrefix,
        folderRole: graphFolderRole(folder.displayName || folder.id),
      };
    });
  }

  async search(
    query: string,
    mailboxId?: string,
    options?: SearchOptions,
  ): Promise<MessageSummary[]> {
    const folderId = this.folderIdFor(mailboxId) ?? "inbox";
    const includeBody = options?.includeBody === true;
    const targetLimit = Math.max(1, Math.min(500, options?.limit ?? 200));
    const pageTop = Math.min(200, targetLimit);
    const params = new URLSearchParams({
      $select: includeBody
        ? "id,subject,from,receivedDateTime,isRead,flag,conversationId,body"
        : "id,subject,from,receivedDateTime,isRead,flag,conversationId",
      $top: String(pageTop),
      $orderby: "receivedDateTime desc",
    });
    const filter: string[] = [];
    if (options?.since) filter.push(`receivedDateTime ge ${options.since.toISOString()}`);
    if (options?.before) filter.push(`receivedDateTime lt ${options.before.toISOString()}`);
    if (filter.length) params.set("$filter", filter.join(" and "));
    const items: GraphMessageStub[] = [];
    let nextPath: string | null = `/me/mailFolders/${encodeURIComponent(folderId)}/messages?${params.toString()}`;
    while (nextPath && items.length < targetLimit) {
      const data = (await this.graphGet(nextPath)) as { value?: GraphMessageStub[]; "@odata.nextLink"?: string };
      for (const item of data.value ?? []) {
        items.push(item);
        if (items.length >= targetLimit) break;
      }
      const nextLink = data["@odata.nextLink"];
      if (!nextLink || items.length >= targetLimit) break;
      const base = this.endpoints.graphBase.replace(/\/$/, "");
      nextPath = nextLink.startsWith(base) ? nextLink.slice(base.length) : null;
    }
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const displayName = await this.folderDisplayName(folderId);
    return items.flatMap((item) => {
      const subject = item.subject ?? "(无主题)";
      const from = item.from?.emailAddress?.address ?? "";
      const body = includeBody
        ? item.body?.contentType?.toLowerCase() === "html"
          ? htmlToText(item.body.content ?? "")
          : item.body?.content ?? ""
        : "";
      const haystack = `${subject} ${from} ${body}`.toLowerCase();
      if (terms.length && !terms.every((term) => haystack.includes(term))) {
        return [];
      }
      return [
        {
          id: this.messageIdFor(item.id),
          mailboxId: this.mailboxIdFor(folderId),
          subject,
          from,
          receivedAt: item.receivedDateTime ?? new Date().toISOString(),
          labels: [displayName],
          unread: item.isRead !== true,
          starred: item.flag?.flagStatus === "flagged",
          ...(item.conversationId ? { conversationId: item.conversationId } : {}),
        },
      ];
    });
  }

  async read(messageId: string, mailboxId?: string): Promise<Message | null> {
    const graphId = this.graphMessageIdFor(messageId);
    if (!graphId) return null;
    const folderId = this.folderIdFor(mailboxId) ?? "inbox";
    const item = (await this.graphGet(
      `/me/messages/${encodeURIComponent(graphId)}?$select=id,subject,from,toRecipients,receivedDateTime,isRead,body,conversationId,flag,internetMessageId,internetMessageHeaders&$expand=attachments($select=id,name,contentType,size)`,
      false,
      true,
    )) as GraphMessageFull | null;
    if (!item) return null;
    const displayName = await this.folderDisplayName(folderId);
    const collected = await collectGraphAttachments(item.attachments, async (attachmentId) => {
      const payload = (await this.graphGet(
        `/me/messages/${encodeURIComponent(graphId)}/attachments/${encodeURIComponent(attachmentId)}`,
        false,
        true,
      )) as { contentBytes?: string } | null;
      return payload?.contentBytes ? Buffer.from(payload.contentBytes, "base64") : undefined;
    });
    const raw = item.body?.content ?? "";
    const isHtml = item.body?.contentType?.toLowerCase() === "html";
    const headerValue = (name: string) =>
      item.internetMessageHeaders?.find((header) => header.name?.toLowerCase() === name)?.value;
    const internetMessageId = normalizeMessageId(item.internetMessageId ?? headerValue("message-id"));
    const inReplyTo = normalizeMessageId(headerValue("in-reply-to"));
    const references = parseMessageIdList(headerValue("references"));
    return {
      id: this.messageIdFor(item.id),
      mailboxId: this.mailboxIdFor(folderId),
      subject: item.subject ?? "(无主题)",
      from: item.from?.emailAddress?.address ?? "",
      to: (item.toRecipients ?? []).flatMap((entry) =>
        entry.emailAddress?.address ? [entry.emailAddress.address] : [],
      ),
      receivedAt: item.receivedDateTime ?? new Date().toISOString(),
      labels: [displayName],
      unread: item.isRead !== true,
      starred: item.flag?.flagStatus === "flagged",
      ...(item.conversationId ? { conversationId: item.conversationId } : {}),
      text: isHtml ? htmlToText(raw) : raw,
      rawHtml: isHtml ? unsanitizedHtml(raw) : undefined,
      attachments: collected.attachments,
      ...(collected.calendar ? { calendar: collected.calendar } : {}),
      ...(internetMessageId ? { internetMessageId } : {}),
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references.length ? { references } : {}),
    };
  }

  async downloadAttachment(
    messageId: string,
    mailboxId: string | undefined,
    index: number,
  ): Promise<AttachmentBytes | null> {
    const graphId = this.graphMessageIdFor(messageId);
    if (!graphId || !Number.isInteger(index) || index < 0) return null;
    void mailboxId;
    const item = (await this.graphGet(
      `/me/messages/${encodeURIComponent(graphId)}?$select=id&$expand=attachments($select=id,name,contentType,size)`,
      false,
      true,
    )) as GraphMessageFull | null;
    if (!item) return null;
    const attachment = item.attachments?.[index];
    if (!attachment?.id) return null;
    const declared = attachment.size ?? 0;
    if (declared > ATTACHMENT_BYTE_LIMIT) throw new AttachmentTooLargeError();
    const full = (await this.graphGet(
      `/me/messages/${encodeURIComponent(graphId)}/attachments/${encodeURIComponent(attachment.id)}`,
      false,
      true,
    )) as GraphAttachment | null;
    if (!full || typeof full.contentBytes !== "string") return null;
    const content = Buffer.from(full.contentBytes, "base64");
    if (content.length > ATTACHMENT_BYTE_LIMIT) throw new AttachmentTooLargeError();
    return {
      name: full.name || attachment.name || "attachment",
      contentType: full.contentType || attachment.contentType || "application/octet-stream",
      size: content.length,
      content,
    };
  }

  async listThread(messageId: string, mailboxId?: string): Promise<MessageSummary[]> {
    const message = await this.read(messageId, mailboxId);
    if (!message) return [];
    const summary: MessageSummary = {
      id: message.id,
      mailboxId: message.mailboxId,
      subject: message.subject,
      from: message.from,
      receivedAt: message.receivedAt,
      labels: message.labels,
      unread: message.unread,
      starred: message.starred,
      ...(message.conversationId ? { conversationId: message.conversationId } : {}),
    };
    if (!message.conversationId) return [summary];
    const filter = `conversationId eq '${message.conversationId.replace(/'/g, "''")}'`;
    const data = (await this.graphGet(
      `/me/messages?$filter=${encodeURIComponent(filter)}&$select=id,subject,from,receivedDateTime,isRead,flag,parentFolderId,conversationId&$top=50`,
    )) as { value?: GraphMessageStub[] };
    const rows = data.value ?? [];
    if (!rows.length) return [summary];
    const receivedMs = (iso?: string) => {
      if (!iso) return 0;
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? ms : 0;
    };
    return rows
      .slice()
      .sort((a, b) => receivedMs(a.receivedDateTime) - receivedMs(b.receivedDateTime))
      .map((item) => ({
        id: this.messageIdFor(item.id),
        mailboxId: item.parentFolderId ? this.mailboxIdFor(item.parentFolderId) : message.mailboxId,
        subject: item.subject ?? "(无主题)",
        from: item.from?.emailAddress?.address ?? "",
        receivedAt: item.receivedDateTime ?? new Date().toISOString(),
        labels: [],
        unread: item.isRead !== true,
        starred: item.flag?.flagStatus === "flagged",
        ...(item.conversationId ? { conversationId: item.conversationId } : {}),
      }));
  }

  sendTarget(): SendTarget {
    return { kind: "ready", from: this.connection.address, transport: "graph" };
  }

  sendTransport(): SmtpTransport {
    return (mail) => this.deliverViaGraph(mail);
  }

  private async deliverViaGraph(mail: OutgoingMail): Promise<{ providerMessageId: string }> {
    const replyGraphId = mail.replyToMessageId ? this.graphMessageIdFor(mail.replyToMessageId) : null;
    if (replyGraphId) {
      return this.deliverDraftViaGraph(mail, replyGraphId);
    }
    const items = buildGraphAttachmentItems(mail);
    const totalBytes = items.reduce((sum, item) => sum + item.content.length, 0);
    if (totalBytes > GRAPH_INLINE_ATTACHMENT_LIMIT) {
      return this.deliverDraftViaGraph(mail, null);
    }
    const attachments = items.map(toInlineGraphAttachment);
    const message: Record<string, unknown> = {
      subject: mail.subject,
      body: { contentType: "text", content: mail.text },
      toRecipients: graphRecipients(mail.to),
      ccRecipients: graphRecipients(mail.cc),
      bccRecipients: graphRecipients(mail.bcc),
      ...(attachments.length ? { attachments } : {}),
    };
    const response = await this.fetchGraph("/me/sendMail", {
      method: "POST",
      body: { message, saveToSentItems: true },
      definiteNotSentOnAuthError: true,
      definiteNotSentOnNetworkError: false,
    });
    if (response.status >= 400 && response.status < 500) {
      throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });
    }
    if (!response.ok) throw new Error(GRAPH_CONNECTION_FAILED);
    // sendMail 返回 202 无正文；用自生成 id 作为 providerMessageId 供幂等与审计使用。
    return { providerMessageId: `graph-sent-${randomUUID()}` };
  }

  private async uploadLargeGraphAttachment(
    draftId: string,
    item: GraphAttachmentItem,
    request: (
      path: string,
      method: "POST" | "PATCH" | "DELETE",
      body?: unknown,
      definiteNotSentOnNetworkError?: boolean,
      notifyOnAuthLoss?: boolean,
    ) => Promise<Response>,
  ): Promise<void> {
    const sessionRes = await request(
      `/me/messages/${encodeURIComponent(draftId)}/attachments/createUploadSession`,
      "POST",
      {
        AttachmentItem: {
          attachmentType: "file",
          name: item.name,
          size: item.content.length,
          contentType: item.contentType,
        },
      },
    );
    if (!sessionRes.ok) {
      throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });
    }
    const sessionBody = (await sessionRes.json()) as { uploadUrl?: string };
    const uploadUrl = sessionBody.uploadUrl?.trim();
    if (!uploadUrl) {
      throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });
    }
    const total = item.content.length;
    for (let offset = 0; offset < total; offset += GRAPH_UPLOAD_CHUNK_BYTES) {
      const end = Math.min(offset + GRAPH_UPLOAD_CHUNK_BYTES, total);
      const chunk = item.content.subarray(offset, end);
      let putRes: Response;
      try {
        putRes = await fetch(uploadUrl, {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(chunk.length),
            "content-range": `bytes ${offset}-${end - 1}/${total}`,
          },
          body: new Uint8Array(chunk),
        });
      } catch {
        throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });
      }
      if (!putRes.ok) {
        throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });
      }
    }
  }

  private async deliverDraftViaGraph(
    mail: OutgoingMail,
    replyGraphId: string | null,
  ): Promise<{ providerMessageId: string }> {
    const request = (
      path: string,
      method: "POST" | "PATCH" | "DELETE",
      body?: unknown,
      definiteNotSentOnNetworkError = true,
      notifyOnAuthLoss = true,
    ): Promise<Response> =>
      this.fetchGraph(path, {
        method,
        body,
        definiteNotSentOnAuthError: true,
        definiteNotSentOnNetworkError,
        notifyOnAuthLoss,
      });

    const draftFields = {
      subject: mail.subject,
      body: { contentType: "text", content: mail.text },
      toRecipients: graphRecipients(mail.to),
      ccRecipients: graphRecipients(mail.cc),
      bccRecipients: graphRecipients(mail.bcc),
    };
    const created = replyGraphId
      ? await request(`/me/messages/${encodeURIComponent(replyGraphId)}/createReply`, "POST", {})
      : await request("/me/messages", "POST", draftFields);
    if (!created.ok) throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });
    const createdBody = (await created.json()) as { id?: string };
    const draftId = createdBody.id?.trim();
    if (!draftId) throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });

    const cleanup = async () => {
      try {
        await request(`/me/messages/${encodeURIComponent(draftId)}`, "DELETE", undefined, true, false);
      } catch {
      }
    };

    try {
      if (replyGraphId) {
        const patched = await request(`/me/messages/${encodeURIComponent(draftId)}`, "PATCH", draftFields);
        if (!patched.ok) throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });
      }

      const items = buildGraphAttachmentItems(mail);
      for (const item of items) {
        if (item.content.length > GRAPH_INLINE_ATTACHMENT_LIMIT) {
          await this.uploadLargeGraphAttachment(draftId, item, request);
        } else {
          const added = await request(
            `/me/messages/${encodeURIComponent(draftId)}/attachments`,
            "POST",
            toInlineGraphAttachment(item),
          );
          if (!added.ok) throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });
        }
      }
    } catch (error) {
      await cleanup();
      throw error;
    }

    let sent: Response;
    try {
      sent = await request(`/me/messages/${encodeURIComponent(draftId)}/send`, "POST", undefined, false);
    } catch (error) {
      if ((error as { definiteNotSent?: boolean })?.definiteNotSent) {
        await cleanup();
      }
      throw error;
    }
    if (sent.status >= 400 && sent.status < 500) {
      await cleanup();
      throw Object.assign(new Error(GRAPH_CONNECTION_FAILED), { definiteNotSent: true });
    }
    if (!sent.ok) throw new Error(GRAPH_CONNECTION_FAILED);
    return { providerMessageId: `graph-sent-${randomUUID()}` };
  }

  async organize(
    messageId: string,
    mailboxId: string | undefined,
    action: OrganizeAction,
    options?: OrganizeOptions,
  ): Promise<void> {
    void mailboxId;
    const graphId = this.graphMessageIdFor(messageId);
    if (!graphId) throw new Error("message not found");
    if (action === "mark_read") {
      await this.graphWrite(`/me/messages/${encodeURIComponent(graphId)}`, "PATCH", { isRead: true });
      return;
    }
    if (action === "star" || action === "unstar") {
      await this.graphWrite(`/me/messages/${encodeURIComponent(graphId)}`, "PATCH", {
        flag: { flagStatus: action === "star" ? "flagged" : "notFlagged" },
      });
      return;
    }
    const destination =
      action === "move"
        ? this.folderIdFor(options?.destinationMailboxId)
        : action === "archive"
          ? "archive"
          : "junkemail";
    if (!destination) {
      throw new MailboxActionError("folder_missing", "没有找到目标文件夹，邮件保持原位");
    }
    await this.graphWrite(`/me/messages/${encodeURIComponent(graphId)}/move`, "POST", {
      destinationId: destination,
    });
  }

  private async graphWrite(path: string, method: "PATCH" | "POST", body: unknown): Promise<void> {
    const response = await this.fetchGraph(path, { method, body });
    if (response.status === 404) throw new Error("message not found");
    if (!response.ok) throw new Error(GRAPH_CONNECTION_FAILED);
  }
}

const MAX_CLAMAV_FETCH_BYTES = 2_000_000;

async function collectGraphAttachments(
  attachments: Array<{ id?: string; name?: string; contentType?: string; size?: number; contentBytes?: string }> | undefined,
  loadBytes?: (attachmentId: string) => Promise<Uint8Array | undefined>,
): Promise<{ attachments: AttachmentInfo[]; calendar?: CalendarInvite }> {
  const result: AttachmentInfo[] = [];
  let calendar: CalendarInvite | undefined;
  const scanner = clamavScannerFromEnv();
  for (const [index, attachment] of (attachments ?? []).entries()) {
    const name = attachment.name || "attachment";
    const contentType = attachment.contentType || "application/octet-stream";
    let bytes = attachment.contentBytes ? Buffer.from(attachment.contentBytes, "base64") : undefined;
    if (!bytes && attachment.id && loadBytes && (isCalendarPart(contentType, name) || clamavWanted(attachment.size, scanner !== null))) {
      const loaded = await loadBytes(attachment.id);
      bytes = loaded ? Buffer.from(loaded) : undefined;
    }
    if (!calendar && bytes && isCalendarPart(contentType, name)) {
      calendar = calendarInviteFromIcs(bytes.toString("utf8")) ?? undefined;
    }
    let scan: AttachmentScan | undefined;
    if (bytes) {
      scan = await verdictFor(bytes);
    } else if (scanner) {
      scan =
        (attachment.size ?? 0) > MAX_CLAMAV_FETCH_BYTES
          ? { status: "unavailable", engine: scanner.engine, signature: "too_large" }
          : await verdictFor(undefined);
    }
    result.push({
      name,
      contentType,
      size: attachment.size ?? bytes?.length ?? 0,
      index,
      downloadable: (attachment.size ?? 0) <= ATTACHMENT_BYTE_LIMIT,
      ...(scan ? { scan } : {}),
    });
  }
  return { attachments: result, ...(calendar ? { calendar } : {}) };
}

function clamavWanted(size: number | undefined, scanEnabled: boolean): boolean {
  return scanEnabled && (size ?? 0) > 0 && (size ?? 0) <= MAX_CLAMAV_FETCH_BYTES;
}
