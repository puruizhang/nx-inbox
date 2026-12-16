import { createHash, randomBytes, randomUUID } from "node:crypto";
import { calendarInviteFromIcs, isCalendarPart, type CalendarInvite } from "./calendar.js";
import { htmlToText, unsanitizedHtml } from "./html-mail.js";
import {
  ATTACHMENT_BYTE_LIMIT,
  AttachmentTooLargeError,
  MailboxActionError,
  assertSafeMailHeaders,
  normalizeMessageId,
  parseMessageIdList,
  type AttachmentBytes,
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

export type GmailEndpoints = {
  authorize: string;
  token: string;
  api: string;
  userinfo: string;
};

export const GMAIL_OAUTH_SCOPE = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
].join(" ");

export const GMAIL_CONNECTION_FAILED = "Gmail connection failed";
const AUTHORIZATION_LOST_MESSAGE = "Google authorization requires reconnection";

export const GOOGLE_OAUTH_ENV = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"] as const;

export function googleOAuthMissing(): string[] {
  return GOOGLE_OAUTH_ENV.filter((name) => !(process.env[name] ?? "").trim());
}

export function googleOAuthConfig(): { clientId: string; clientSecret: string; redirectUri: string } | null {
  if (googleOAuthMissing().length) return null;
  return {
    clientId: (process.env.GOOGLE_CLIENT_ID ?? "").trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET ?? "").trim(),
    redirectUri: (process.env.GOOGLE_REDIRECT_URI ?? "").trim(),
  };
}

export function defaultGmailEndpoints(): GmailEndpoints {
  return {
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    api: "https://gmail.googleapis.com/gmail/v1",
    userinfo: "https://www.googleapis.com/oauth2/v2/userinfo",
  };
}

let endpointsOverride: GmailEndpoints | null = null;

export function setGmailEndpointsOverride(endpoints: GmailEndpoints | null): void {
  endpointsOverride = endpoints;
}

export function gmailEndpoints(): GmailEndpoints {
  return endpointsOverride ?? defaultGmailEndpoints();
}

type GmailTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
};

type GmailLabel = { id: string; name?: string; type?: string };

type GmailPart = {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
};

type GmailMessage = {
  id: string;
  threadId?: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: GmailPart;
};

export type GmailConnection = {
  connectionId: string;
  address: string;
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  endpoints?: GmailEndpoints;
  onRefreshTokenRotated?: (refreshToken: string) => void;
  onAuthorizationLost?: (message: string) => void;
};

function encodeHeaderValue(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function base64Body(text: string): string {
  return Buffer.from(text, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n");
}

function gmailFolderRole(labelId: string): FolderRole {
  switch (labelId) {
    case "INBOX": return "inbox";
    case "SENT": return "sent";
    case "DRAFT": return "drafts";
    case "SPAM": return "junk";
    default: return "other";
  }
}

function safeAttachmentContentType(value: string): string {
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, "").trim();
  return /^[\w.+-]+\/[\w.+-]+$/.test(cleaned) ? cleaned : "application/octet-stream";
}

function safeAttachmentFilename(value: string): string {
  return value.replace(/[\x00-\x1f\x7f"\\]/g, "_");
}

function base64Buffer(content: Buffer): string {
  return content.toString("base64").replace(/(.{76})/g, "$1\r\n");
}

export function buildRfc822(mail: OutgoingMail): string {
  assertSafeMailHeaders(mail);
  const headers = [
    `From: ${mail.from}`,
    `To: ${mail.to.join(", ")}`,
    mail.cc.length ? `Cc: ${mail.cc.join(", ")}` : null,
    mail.bcc.length ? `Bcc: ${mail.bcc.join(", ")}` : null,
    `Subject: ${encodeHeaderValue(mail.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    mail.inReplyTo ? `In-Reply-To: ${mail.inReplyTo}` : null,
    mail.references?.length ? `References: ${mail.references.join(" ")}` : null,
    "MIME-Version: 1.0",
  ].filter((line): line is string => line !== null);
  const attachments = mail.attachments ?? [];
  if (!mail.icalendar && attachments.length === 0) {
    headers.push("Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64");
    return `${headers.join("\r\n")}\r\n\r\n${base64Body(mail.text)}\r\n`;
  }
  if (attachments.length === 0) {
    const boundary = `nx-${randomBytes(8).toString("hex")}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const parts = [
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      base64Body(mail.text),
      `--${boundary}`,
      "Content-Type: text/calendar; charset=utf-8; method=REPLY",
      "Content-Transfer-Encoding: base64",
      "",
      base64Body(mail.icalendar ?? ""),
      `--${boundary}--`,
      "",
    ].join("\r\n");
    return `${headers.join("\r\n")}\r\n\r\n${parts}`;
  }

  const mixedBoundary = `nx-${randomBytes(8).toString("hex")}`;
  const bodyBoundary = `nx-${randomBytes(8).toString("hex")}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
  const parts = mail.icalendar
    ? [
        `--${mixedBoundary}`,
        `Content-Type: multipart/alternative; boundary="${bodyBoundary}"`,
        "",
        `--${bodyBoundary}`,
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        base64Body(mail.text),
        `--${bodyBoundary}`,
        "Content-Type: text/calendar; charset=utf-8; method=REPLY",
        "Content-Transfer-Encoding: base64",
        "",
        base64Body(mail.icalendar),
        `--${bodyBoundary}--`,
        "",
      ]
    : [
        `--${mixedBoundary}`,
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        base64Body(mail.text),
      ];
  for (const attachment of attachments) {
    parts.push(
      `--${mixedBoundary}`,
      `Content-Type: ${safeAttachmentContentType(attachment.contentType)}`,
      `Content-Disposition: attachment; filename="${encodeHeaderValue(safeAttachmentFilename(attachment.filename))}"`,
      "Content-Transfer-Encoding: base64",
      "",
      base64Buffer(attachment.content),
    );
  }
  parts.push(`--${mixedBoundary}--`, "");
  return `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}`;
}

function headerValue(part: GmailPart | undefined, name: string): string {
  return part?.headers?.find((header) => header.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function decodePart(data?: string): string {
  if (!data) return "";
  return Buffer.from(data, "base64url").toString("utf8");
}

type SharedTokenEntry = {
  value: string;
  expiresAt: number;
  refreshTokenHash: string;
  refreshToken: string;
};

const sharedGmailTokens = new Map<string, SharedTokenEntry>();
const sharedGmailRefreshes = new Map<string, Promise<SharedTokenEntry>>();

function refreshTokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export class GmailApiProvider implements Provider {
  readonly kind = "gmail" as const;
  private readonly labelNames = new Map<string, string>();

  constructor(private readonly connection: GmailConnection) {}

  private tokenCacheKey(): string {
    return `${this.connection.connectionId}:${this.endpoints.token}`;
  }

  private get endpoints(): GmailEndpoints {
    return this.connection.endpoints ?? gmailEndpoints();
  }

  matchesMailbox(mailboxId: string): boolean {
    return mailboxId.startsWith(`${this.connection.connectionId}-`);
  }

  cacheConnectionId(): string {
    return this.connection.connectionId;
  }

  cacheVersion(): string {
    return createHash("sha256").update(this.connection.refreshToken).digest("hex").slice(0, 16);
  }

  defaultMailboxId(): string {
    return this.mailboxIdFor("INBOX");
  }

  private async getAccessToken(): Promise<string> {
    const key = this.tokenCacheKey();
    const currentHash = refreshTokenFingerprint(this.connection.refreshToken);
    const cached = sharedGmailTokens.get(key);
    if (
      cached &&
      cached.refreshTokenHash === currentHash &&
      cached.expiresAt > Date.now() + 60_000
    ) {
      return cached.value;
    }
    const flightKey = `${key}:${currentHash}`;
    const existing = sharedGmailRefreshes.get(flightKey);
    if (existing) {
      const entry = await existing;
      if (entry.refreshToken !== this.connection.refreshToken) {
        this.connection.refreshToken = entry.refreshToken;
      }
      return entry.value;
    }
    const pending = this.refreshAccessToken(key, currentHash).finally(() => {
      if (sharedGmailRefreshes.get(flightKey) === pending) {
        sharedGmailRefreshes.delete(flightKey);
      }
    });
    sharedGmailRefreshes.set(flightKey, pending);
    return (await pending).value;
  }

  private invalidateAccessToken(token: string): void {
    const key = this.tokenCacheKey();
    const cached = sharedGmailTokens.get(key);
    if (cached?.value === token) {
      sharedGmailTokens.delete(key);
    }
  }

  private async refreshAccessToken(key: string, currentHash: string): Promise<SharedTokenEntry> {
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: this.connection.clientId,
      client_secret: this.connection.clientSecret,
      refresh_token: this.connection.refreshToken,
    });
    let response: Response;
    try {
      response = await fetch(this.endpoints.token, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
    } catch {
      throw new Error(GMAIL_CONNECTION_FAILED);
    }
    if (!response.ok) {
      if (response.status === 400 || response.status === 401) {
        sharedGmailTokens.delete(key);
        this.connection.onAuthorizationLost?.(AUTHORIZATION_LOST_MESSAGE);
      }
      throw new Error(GMAIL_CONNECTION_FAILED);
    }
    const payload = (await response.json()) as GmailTokenResponse;
    if (!payload.access_token) throw new Error(GMAIL_CONNECTION_FAILED);
    let nextRefreshToken = this.connection.refreshToken;
    let nextHash = currentHash;
    if (payload.refresh_token && payload.refresh_token !== this.connection.refreshToken) {
      nextRefreshToken = payload.refresh_token;
      nextHash = refreshTokenFingerprint(payload.refresh_token);
      this.connection.refreshToken = payload.refresh_token;
      this.connection.onRefreshTokenRotated?.(payload.refresh_token);
    }
    const entry: SharedTokenEntry = {
      value: payload.access_token,
      expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000,
      refreshTokenHash: nextHash,
      refreshToken: nextRefreshToken,
    };
    sharedGmailTokens.set(key, entry);
    return entry;
  }

  private async gmail(path: string, init?: RequestInit, allowRetry = true): Promise<Response> {
    const token = await this.getAccessToken();
    let response: Response;
    try {
      response = await fetch(`${this.endpoints.api}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init?.body ? { "content-type": "application/json" } : {}),
          ...(init?.headers ?? {}),
        },
      });
    } catch {
      throw new Error(GMAIL_CONNECTION_FAILED);
    }
    if (response.status === 401 && allowRetry) {
      this.invalidateAccessToken(token);
      return this.gmail(path, init, false);
    }
    if (response.status === 401) {
      this.connection.onAuthorizationLost?.(AUTHORIZATION_LOST_MESSAGE);
      throw new Error(GMAIL_CONNECTION_FAILED);
    }
    return response;
  }

  private mailboxIdFor(labelId: string): string {
    return `${this.connection.connectionId}-${Buffer.from(labelId, "utf8").toString("base64url")}`;
  }

  private labelIdFor(mailboxId?: string): string {
    if (!mailboxId) return "INBOX";
    const encoded = mailboxId.slice(this.connection.connectionId.length + 1);
    if (!encoded || encoded.startsWith("msg-")) return "INBOX";
    try {
      return Buffer.from(encoded, "base64url").toString("utf8") || "INBOX";
    } catch {
      return "INBOX";
    }
  }

  private labelIdFromMailbox(mailboxId: string): string | null {
    const prefix = `${this.connection.connectionId}-`;
    if (!mailboxId.startsWith(prefix)) return null;
    const encoded = mailboxId.slice(prefix.length);
    if (!encoded || encoded.startsWith("msg-")) return null;
    try {
      return Buffer.from(encoded, "base64url").toString("utf8") || null;
    } catch {
      return null;
    }
  }

  private messageIdFor(gmailId: string): string {
    return `${this.connection.connectionId}-msg-${Buffer.from(gmailId, "utf8").toString("base64url")}`;
  }

  private gmailMessageIdFor(messageId: string): string | null {
    const prefix = `${this.connection.connectionId}-msg-`;
    if (!messageId.startsWith(prefix)) return null;
    try {
      const decoded = Buffer.from(messageId.slice(prefix.length), "base64url").toString("utf8");
      return decoded || null;
    } catch {
      return null;
    }
  }

  async listMailboxes(): Promise<Mailbox[]> {
    const response = await this.gmail("/users/me/labels");
    if (!response.ok) throw new Error(GMAIL_CONNECTION_FAILED);
    const data = (await response.json()) as { labels?: GmailLabel[] };
    return (data.labels ?? [])
      .filter((label) => label.id && !label.id.startsWith("CATEGORY_"))
      .map((label) => {
        this.labelNames.set(label.id, label.name || label.id);
        return {
          id: this.mailboxIdFor(label.id),
          displayName: label.name || label.id,
          address: this.connection.address,
          provider: "gmail" as const,
          status: "connected" as const,
          connectionId: this.connection.connectionId,
          folderRole: gmailFolderRole(label.id),
        };
      });
  }

  async search(query: string, mailboxId?: string, options?: SearchOptions): Promise<MessageSummary[]> {
    const labelId = this.labelIdFor(mailboxId);
    const q = [query.trim(), options?.since ? `after:${ymd(options.since)}` : "", options?.before ? `before:${ymd(options.before)}` : ""]
      .filter(Boolean)
      .join(" ");
    const targetLimit = Math.max(1, Math.min(250, options?.limit ?? 20));
    const messageIds: string[] = [];
    let pageToken: string | undefined;
    while (messageIds.length < targetLimit) {
      const pageSize = Math.min(100, targetLimit - messageIds.length);
      const params = new URLSearchParams({ maxResults: String(pageSize), labelIds: labelId });
      if (q) params.set("q", q);
      if (pageToken) params.set("pageToken", pageToken);
      const list = await this.gmail(`/users/me/messages?${params.toString()}`);
      if (!list.ok) throw new Error(GMAIL_CONNECTION_FAILED);
      const data = (await list.json()) as { messages?: Array<{ id: string }>; nextPageToken?: string };
      for (const item of data.messages ?? []) {
        messageIds.push(item.id);
        if (messageIds.length >= targetLimit) break;
      }
      pageToken = data.nextPageToken;
      if (!pageToken || !data.messages?.length) break;
    }

    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const results = new Array<MessageSummary | null>(messageIds.length).fill(null);
    const concurrency = Math.min(6, Math.max(1, messageIds.length));
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= messageIds.length) return;
        const id = messageIds[index];
        const response = await this.gmail(
          `/users/me/messages/${encodeURIComponent(id)}?format=${options?.includeBody ? "full" : "metadata"}&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
        );
        if (!response.ok) continue;
        const message = (await response.json()) as GmailMessage;
        const subject = headerValue(message.payload, "Subject") || "(无主题)";
        const from = headerValue(message.payload, "From");
        const body = options?.includeBody ? plainText(message.payload) : "";
        if (terms.length && !terms.every((term) => `${subject} ${from} ${body}`.toLowerCase().includes(term))) continue;
        const receivedAt = message.internalDate
          ? new Date(Number(message.internalDate)).toISOString()
          : new Date().toISOString();
        results[index] = {
          id: this.messageIdFor(message.id),
          mailboxId: this.mailboxIdFor(labelId),
          subject,
          from,
          receivedAt,
          labels: [this.labelNames.get(labelId) || labelId],
          unread: message.labelIds?.includes("UNREAD") ?? false,
          starred: Boolean(message.labelIds?.includes("STARRED")),
          ...(message.threadId ? { conversationId: message.threadId } : {}),
        };
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return results.filter((item): item is MessageSummary => item !== null);
  }

  async read(messageId: string, mailboxId?: string): Promise<Message | null> {
    const gmailId = this.gmailMessageIdFor(messageId);
    if (!gmailId) return null;
    const response = await this.gmail(`/users/me/messages/${encodeURIComponent(gmailId)}?format=full`);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(GMAIL_CONNECTION_FAILED);
    const message = (await response.json()) as GmailMessage;
    const labelId = this.labelIdFor(mailboxId);
    const html = htmlBody(message.payload);
    const text = plainText(message.payload) || "";
    const collected = await this.collectAttachments(gmailId, message.payload);
    const internetMessageId = normalizeMessageId(headerValue(message.payload, "Message-ID"));
    const inReplyTo = normalizeMessageId(headerValue(message.payload, "In-Reply-To"));
    const references = parseMessageIdList(headerValue(message.payload, "References"));
    const threadId = message.threadId?.trim() || undefined;
    return {
      id: this.messageIdFor(message.id),
      mailboxId: this.mailboxIdFor(labelId),
      subject: headerValue(message.payload, "Subject") || "(无主题)",
      from: headerValue(message.payload, "From"),
      to: splitAddresses(headerValue(message.payload, "To")),
      receivedAt: message.internalDate ? new Date(Number(message.internalDate)).toISOString() : new Date().toISOString(),
      labels: [this.labelNames.get(labelId) || labelId],
      unread: message.labelIds?.includes("UNREAD") ?? false,
      starred: Boolean(message.labelIds?.includes("STARRED")),
      text,
      ...(html ? { rawHtml: unsanitizedHtml(html) } : {}),
      ...(collected.attachments.length ? { attachments: collected.attachments } : {}),
      ...(collected.calendar ? { calendar: collected.calendar } : {}),
      ...(internetMessageId ? { internetMessageId } : {}),
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references.length ? { references } : {}),
      ...(threadId ? { conversationId: threadId, threadId } : {}),
    };
  }

  private async collectAttachments(
    gmailId: string,
    part: GmailPart | undefined,
  ): Promise<{
    attachments: Array<{ name: string; contentType: string; size: number; scan?: AttachmentScan }>;
    calendar?: CalendarInvite;
  }> {
    const attachments: Array<{ name: string; contentType: string; size: number; scan?: AttachmentScan }> = [];
    let calendar: CalendarInvite | undefined;
    const visit = async (node: GmailPart | undefined) => {
      if (!node) return;
      const name = node.filename || "";
      const contentType = node.mimeType || "application/octet-stream";
      const calendarPart = isCalendarPart(contentType, name);
      const isAttachment = Boolean(name) || calendarPart || Boolean(node.body?.attachmentId);
      if (isAttachment && (name || calendarPart)) {
        const scanner = clamavScannerFromEnv();
        const exceedsReadCap =
          !node.body?.data &&
          Boolean(node.body?.attachmentId) &&
          (node.body?.size ?? 0) > 2_000_000;
        let bytes: Buffer | undefined;
        if (node.body?.data) bytes = Buffer.from(node.body.data, "base64url");
        else if (node.body?.attachmentId && (calendarPart || scanner) && !exceedsReadCap) {
          bytes = await this.fetchAttachment(gmailId, node.body.attachmentId);
        }
        if (!calendar && calendarPart && bytes) calendar = calendarInviteFromIcs(bytes.toString("utf8")) ?? undefined;
        if (name || node.body?.attachmentId) {
          const scan: AttachmentScan | undefined =
            exceedsReadCap && scanner
              ? { status: "unavailable", engine: scanner.engine, signature: "too_large" }
              : await verdictFor(bytes);
          attachments.push({
            name: name || "invite.ics",
            contentType,
            size: node.body?.size ?? bytes?.length ?? 0,
            ...(scan ? { scan } : {}),
          });
        }
      }
      for (const child of node.parts ?? []) await visit(child);
    };
    await visit(part);
    return { attachments, ...(calendar ? { calendar } : {}) };
  }

  private async fetchAttachment(gmailId: string, attachmentId: string): Promise<Buffer | undefined> {
    const response = await this.gmail(
      `/users/me/messages/${encodeURIComponent(gmailId)}/attachments/${encodeURIComponent(attachmentId)}`,
    );
    if (!response.ok) return undefined;
    const payload = (await response.json()) as { data?: string };
    if (!payload.data) return undefined;
    return Buffer.from(payload.data, "base64url");
  }

  async downloadAttachment(
    messageId: string,
    mailboxId: string | undefined,
    index: number,
  ): Promise<AttachmentBytes | null> {
    const gmailId = this.gmailMessageIdFor(messageId);
    if (!gmailId || !Number.isInteger(index) || index < 0) return null;
    void mailboxId;
    const response = await this.gmail(`/users/me/messages/${encodeURIComponent(gmailId)}?format=full`);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(GMAIL_CONNECTION_FAILED);
    const message = (await response.json()) as GmailMessage;
    const attachments: GmailPart[] = [];
    const visit = (part: GmailPart | undefined) => {
      if (!part) return;
      const name = part.filename || "";
      const calendarPart = isCalendarPart(part.mimeType || "application/octet-stream", name);
      if ((name || calendarPart) && (name || part.body?.attachmentId)) attachments.push(part);
      for (const child of part.parts ?? []) visit(child);
    };
    visit(message.payload);
    const attachment = attachments[index];
    if (!attachment) return null;
    const declaredSize = attachment.body?.size ?? 0;
    if (declaredSize > ATTACHMENT_BYTE_LIMIT) throw new AttachmentTooLargeError();
    const content = attachment.body?.data !== undefined
      ? Buffer.from(attachment.body.data, "base64url")
      : attachment.body?.attachmentId
        ? await this.fetchAttachment(gmailId, attachment.body.attachmentId)
        : undefined;
    if (!content) return null;
    if (content.length > ATTACHMENT_BYTE_LIMIT) throw new AttachmentTooLargeError();
    return {
      name: attachment.filename || "invite.ics",
      contentType: attachment.mimeType || "application/octet-stream",
      size: content.length,
      content,
    };
  }

  async listThread(messageId: string, mailboxId?: string): Promise<MessageSummary[]> {
    const gmailId = this.gmailMessageIdFor(messageId);
    if (!gmailId) return [];
    const targetResponse = await this.gmail(
      `/users/me/messages/${encodeURIComponent(gmailId)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
    );
    if (targetResponse.status === 404) return [];
    if (!targetResponse.ok) throw new Error(GMAIL_CONNECTION_FAILED);
    const target = (await targetResponse.json()) as GmailMessage;
    if (!target.threadId) return [];
    const params = new URLSearchParams({ format: "metadata" });
    for (const name of ["Subject", "From", "Date"]) params.append("metadataHeaders", name);
    const threadResponse = await this.gmail(
      `/users/me/threads/${encodeURIComponent(target.threadId)}?${params.toString()}`,
    );
    if (threadResponse.status === 404) return [];
    if (!threadResponse.ok) throw new Error(GMAIL_CONNECTION_FAILED);
    const thread = (await threadResponse.json()) as { messages?: GmailMessage[] };
    const labelId = this.labelIdFor(mailboxId);
    return (thread.messages ?? [])
      .slice()
      .sort((a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0))
      .map((message) => ({
        id: this.messageIdFor(message.id),
        mailboxId: this.mailboxIdFor(labelId),
        subject: headerValue(message.payload, "Subject") || "(无主题)",
        from: headerValue(message.payload, "From"),
        receivedAt: message.internalDate
          ? new Date(Number(message.internalDate)).toISOString()
          : new Date().toISOString(),
        labels: [this.labelNames.get(labelId) || labelId],
        unread: message.labelIds?.includes("UNREAD") ?? false,
        starred: Boolean(message.labelIds?.includes("STARRED")),
        ...(message.threadId ? { conversationId: message.threadId } : {}),
      }));
  }

  sendTarget(): SendTarget {
    return { kind: "ready", from: this.connection.address, transport: "gmail" };
  }

  sendTransport(): SmtpTransport {
    return (mail) => this.deliver(mail);
  }

  private async deliver(mail: OutgoingMail): Promise<{ providerMessageId: string }> {
    const raw = Buffer.from(buildRfc822(mail), "utf8").toString("base64url");
    const payloadBody: Record<string, string> = { raw };
    if (mail.threadId) payloadBody.threadId = mail.threadId;
    let token: string;
    try {
      token = await this.getAccessToken();
    } catch (error) {
      throw Object.assign(
        error instanceof Error ? error : new Error(GMAIL_CONNECTION_FAILED),
        { definiteNotSent: true },
      );
    }
    let response: Response;
    try {
      response = await fetch(`${this.endpoints.api}/users/me/messages/send`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payloadBody),
      });
    } catch {
      throw new Error(GMAIL_CONNECTION_FAILED);
    }
    if (response.status === 401) {
      this.invalidateAccessToken(token);
      let retryToken: string;
      try {
        retryToken = await this.getAccessToken();
      } catch (error) {
        throw Object.assign(
          error instanceof Error ? error : new Error(GMAIL_CONNECTION_FAILED),
          { definiteNotSent: true },
        );
      }
      try {
        response = await fetch(`${this.endpoints.api}/users/me/messages/send`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${retryToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payloadBody),
        });
      } catch {
        throw new Error(GMAIL_CONNECTION_FAILED);
      }
      if (response.status === 401) {
        this.connection.onAuthorizationLost?.(AUTHORIZATION_LOST_MESSAGE);
        throw Object.assign(new Error(GMAIL_CONNECTION_FAILED), { definiteNotSent: true });
      }
    }
    if (response.status >= 400 && response.status < 500) {
      throw Object.assign(new Error(GMAIL_CONNECTION_FAILED), { definiteNotSent: true });
    }
    if (!response.ok) throw new Error(GMAIL_CONNECTION_FAILED);
    const payload = (await response.json()) as { id?: string };
    return { providerMessageId: payload.id ? `gmail-sent-${payload.id}` : `gmail-sent-${randomUUID()}` };
  }

  async organize(
    messageId: string,
    mailboxId: string | undefined,
    action: OrganizeAction,
    options?: OrganizeOptions,
  ): Promise<void> {
    const gmailId = this.gmailMessageIdFor(messageId);
    if (!gmailId) throw new Error("message not found");
    let body: { addLabelIds?: string[]; removeLabelIds?: string[] };
    switch (action) {
      case "mark_read": body = { removeLabelIds: ["UNREAD"] }; break;
      case "archive": body = { removeLabelIds: ["INBOX"] }; break;
      case "junk": body = { addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] }; break;
      case "star": body = { addLabelIds: ["STARRED"] }; break;
      case "unstar": body = { removeLabelIds: ["STARRED"] }; break;
      case "move": {
        const destinationMailboxId = options?.destinationMailboxId;
        const destinationLabel = destinationMailboxId ? this.labelIdFromMailbox(destinationMailboxId) : null;
        const sourceLabel = mailboxId ? this.labelIdFromMailbox(mailboxId) : "INBOX";
        if (!destinationLabel || !sourceLabel) {
          throw new MailboxActionError("folder_missing", "没有指定同一 Gmail 连接中的目标文件夹，邮件保持原位");
        }
        const labelsResponse = await this.gmail("/users/me/labels");
        if (labelsResponse.status === 400 || labelsResponse.status === 404) {
          throw new MailboxActionError("folder_missing", "没有找到目标文件夹，邮件保持原位");
        }
        if (!labelsResponse.ok) throw new Error(GMAIL_CONNECTION_FAILED);
        const labels = (await labelsResponse.json()) as { labels?: GmailLabel[] };
        if (!(labels.labels ?? []).some((label) => label.id === destinationLabel)) {
          throw new MailboxActionError("folder_missing", "没有找到目标文件夹，邮件保持原位");
        }
        body = {
          addLabelIds: [destinationLabel],
          removeLabelIds: sourceLabel !== destinationLabel ? [sourceLabel] : [],
        };
        break;
      }
      default: {
        const exhaustive: never = action;
        throw new Error(`unsupported Gmail organize action: ${exhaustive}`);
      }
    }
    const response = await this.gmail(`/users/me/messages/${encodeURIComponent(gmailId)}/modify`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (action === "move" && (response.status === 400 || response.status === 404)) {
      throw new MailboxActionError("folder_missing", "没有找到目标文件夹，邮件保持原位");
    }
    if (response.status === 404) throw new Error("message not found");
    if (!response.ok) throw new Error(GMAIL_CONNECTION_FAILED);
  }
}

function ymd(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}/${month}/${day}`;
}

function splitAddresses(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function htmlBody(part: GmailPart | undefined): string | undefined {
  if (!part) return undefined;
  if (part.mimeType?.toLowerCase() === "text/html" && part.body?.data && !part.filename) {
    return decodePart(part.body.data);
  }
  for (const child of part.parts ?? []) {
    const html = htmlBody(child);
    if (html) return html;
  }
  return undefined;
}

function plainText(part: GmailPart | undefined): string {
  if (!part) return "";
  const mimeType = part.mimeType?.toLowerCase();
  if ((mimeType === "text/plain" || !mimeType) && part.body?.data && !part.filename) {
    return decodePart(part.body.data);
  }
  for (const child of part.parts ?? []) {
    const text = plainText(child);
    if (text) return text;
  }
  if (mimeType === "text/html" && part.body?.data && !part.filename) {
    return htmlToText(decodePart(part.body.data));
  }
  return "";
}
