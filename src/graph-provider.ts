import { createHash, randomBytes, randomUUID } from "node:crypto";
import { calendarInviteFromIcs, isCalendarPart, type CalendarInvite } from "./calendar.js";
import { htmlToText, unsanitizedHtml } from "./html-mail.js";
import {
  ATTACHMENT_BYTE_LIMIT,
  AttachmentTooLargeError,
  MailboxActionError,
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
import { verdictFor } from "./virus-scan.js";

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

export class OAuthStateStore {
  private readonly entries = new Map<string, OAuthStateEntry>();

  constructor(
    private readonly ttlMs = 10 * 60 * 1000,
    public now: () => number = () => Date.now(),
  ) {}

  issue(userId: string, audience?: Partial<OAuthStateAudience>): string {
    const nowMs = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) this.entries.delete(key);
    }
    const state = randomBytes(32).toString("base64url");
    this.entries.set(hashState(state), {
      userId,
      expiresAt: nowMs + this.ttlMs,
      provider: audience?.provider ?? "microsoft",
      tenant: audience?.tenant?.trim() || "organizations",
      ...(audience?.client ? { client: audience.client } : {}),
      ...(audience?.codeChallenge ? { codeChallenge: audience.codeChallenge } : {}),
    });
    return state;
  }

  peek(state: string): OAuthStateEntry | null {
    if (!state) return null;
    const key = hashState(state);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    return { ...entry };
  }

  takeByState(state: string): OAuthStateEntry | null {
    if (!state) return null;
    const key = hashState(state);
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) return null;
    return { ...entry };
  }

  take(state: string, userId: string): OAuthStateAudience | null {
    const key = hashState(state);
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry) return null;
    if (entry.userId !== userId) return null;
    if (entry.expiresAt <= this.now()) return null;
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

export class GraphProvider implements Provider {
  readonly kind = "outlook" as const;
  private readonly connection: GraphConnection;
  private cachedAccessToken: { value: string; expiresAt: number } | null = null;
  private readonly folderNames = new Map<string, string>();

  constructor(connection: GraphConnection) {
    this.connection = connection;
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

  defaultMailboxId(): string {
    return this.mailboxIdFor("inbox");
  }

  private async getAccessToken(): Promise<string> {
    if (this.cachedAccessToken && this.cachedAccessToken.expiresAt > Date.now() + 60_000) {
      return this.cachedAccessToken.value;
    }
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
      this.connection.onAuthorizationLost?.(AUTHORIZATION_LOST_MESSAGE);
      throw new Error(GRAPH_CONNECTION_FAILED);
    }
    const payload = (await response.json()) as GraphTokenResponse;
    if (!payload.access_token) throw new Error(GRAPH_CONNECTION_FAILED);
    this.cachedAccessToken = {
      value: payload.access_token,
      expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000,
    };
    if (
      typeof payload.refresh_token === "string" &&
      payload.refresh_token &&
      payload.refresh_token !== this.connection.refreshToken
    ) {
      this.connection.refreshToken = payload.refresh_token;
      this.connection.onRefreshTokenRotated?.(payload.refresh_token);
    }
    return payload.access_token;
  }

  private async graphGet(path: string, allowRetry = true, preferText = true): Promise<unknown> {
    const token = await this.getAccessToken();
    let response: Response;
    try {
      response = await fetch(`${this.endpoints.graphBase}${path}`, {
        headers: {
          authorization: `Bearer ${token}`,
          ...(preferText ? { prefer: 'outlook.body-content-type="Text"' } : {}),
        },
      });
    } catch {
      throw new Error(GRAPH_CONNECTION_FAILED);
    }
    if (response.status === 401 && allowRetry) {
      this.cachedAccessToken = null;
      return this.graphGet(path, false, preferText);
    }
    if (response.status === 401) {
      this.connection.onAuthorizationLost?.(AUTHORIZATION_LOST_MESSAGE);
      throw new Error(GRAPH_CONNECTION_FAILED);
    }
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
        ? "id,subject,from,receivedDateTime,isRead,body"
        : "id,subject,from,receivedDateTime,isRead",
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
        },
      ];
    });
  }

  async read(messageId: string, mailboxId?: string): Promise<Message | null> {
    const graphId = this.graphMessageIdFor(messageId);
    if (!graphId) return null;
    const folderId = this.folderIdFor(mailboxId) ?? "inbox";
    const item = (await this.graphGet(
      `/me/messages/${encodeURIComponent(graphId)}?$select=id,subject,from,toRecipients,receivedDateTime,isRead,body,conversationId,flag&$expand=attachments($select=id,name,contentType,size)`,
      true,
      false,
    )) as GraphMessageFull;
    if (!item) return null;
    const displayName = await this.folderDisplayName(folderId);
    const collected = await collectGraphAttachments(item.attachments, async (attachmentId) => {
      const payload = (await this.graphGet(
        `/me/messages/${encodeURIComponent(graphId)}/attachments/${encodeURIComponent(attachmentId)}`,
        true,
        false,
      )) as { contentBytes?: string };
      return payload.contentBytes ? Buffer.from(payload.contentBytes, "base64") : undefined;
    });
    const raw = item.body?.content ?? "";
    const isHtml = item.body?.contentType?.toLowerCase() === "html";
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
      conversationId: item.conversationId,
      text: isHtml ? htmlToText(raw) : raw,
      rawHtml: isHtml ? unsanitizedHtml(raw) : undefined,
      attachments: collected.attachments,
      ...(collected.calendar ? { calendar: collected.calendar } : {}),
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
      true,
      false,
    )) as GraphMessageFull;
    const attachment = item.attachments?.[index];
    if (!attachment?.id) return null;
    const declared = attachment.size ?? 0;
    if (declared > ATTACHMENT_BYTE_LIMIT) throw new AttachmentTooLargeError();
    const full = (await this.graphGet(
      `/me/messages/${encodeURIComponent(graphId)}/attachments/${encodeURIComponent(attachment.id)}`,
      true,
      false,
    )) as GraphAttachment;
    const content = Buffer.from(full.contentBytes ?? "", "base64");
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
    const summary = {
      id: message.id,
      mailboxId: message.mailboxId,
      subject: message.subject,
      from: message.from,
      receivedAt: message.receivedAt,
      labels: message.labels,
      unread: message.unread,
      conversationId: message.conversationId,
    };
    if (!message.conversationId) return [summary];
    const filter = `conversationId eq '${message.conversationId.replace(/'/g, "''")}'`;
    const data = (await this.graphGet(
      `/me/messages?$filter=${encodeURIComponent(filter)}&$select=id,subject,from,receivedDateTime,isRead,parentFolderId,conversationId&$top=50`,
    )) as { value?: GraphMessageStub[] };
    const rows = data.value ?? [];
    if (!rows.length) return [summary];
    return rows.map((item) => ({
      id: this.messageIdFor(item.id),
      mailboxId: item.parentFolderId ? this.mailboxIdFor(item.parentFolderId) : message.mailboxId,
      subject: item.subject ?? "(无主题)",
      from: item.from?.emailAddress?.address ?? "",
      receivedAt: item.receivedDateTime ?? new Date().toISOString(),
      labels: [],
      unread: item.isRead !== true,
      conversationId: item.conversationId,
    }));
  }

  sendTarget(): SendTarget {
    return { kind: "ready", from: this.connection.address, transport: "graph" };
  }

  sendTransport(): SmtpTransport {
    return (mail) => this.deliverViaGraph(mail);
  }

  private async deliverViaGraph(mail: OutgoingMail): Promise<{ providerMessageId: string }> {
    const recipients = (addresses: string[]) =>
      addresses.map((address) => ({ emailAddress: { address } }));
    const message: Record<string, unknown> = {
      subject: mail.subject,
      body: { contentType: "text", content: mail.text },
      toRecipients: recipients(mail.to),
      ccRecipients: recipients(mail.cc),
      bccRecipients: recipients(mail.bcc),
      ...((mail.attachments ?? []).length
        ? {
            attachments: (mail.attachments ?? []).map((attachment) => ({
              "@odata.type": "#microsoft.graph.fileAttachment",
              name: attachment.filename,
              contentType: attachment.contentType,
              contentBytes: attachment.content.toString("base64"),
            })),
          }
        : {}),
    };
    if (mail.icalendar) {
      message.attachments = [
        {
          "@odata.type": "#microsoft.graph.fileAttachment",
          name: "reply.ics",
          contentType: "text/calendar; method=REPLY",
          contentBytes: Buffer.from(mail.icalendar, "utf8").toString("base64"),
        },
      ];
    }
    const token = await this.getAccessToken();
    let response: Response;
    try {
      response = await fetch(`${this.endpoints.graphBase}/me/sendMail`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ message, saveToSentItems: true }),
      });
    } catch {
      throw new Error(GRAPH_CONNECTION_FAILED);
    }
    if (response.status === 401) {
      this.connection.onAuthorizationLost?.(AUTHORIZATION_LOST_MESSAGE);
      throw new Error(GRAPH_CONNECTION_FAILED);
    }
    if (!response.ok) throw new Error(GRAPH_CONNECTION_FAILED);
    // sendMail 返回 202 无正文；用自生成 id 作为 providerMessageId 供幂等与审计使用。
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
    const token = await this.getAccessToken();
    let response: Response;
    try {
      response = await fetch(`${this.endpoints.graphBase}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error(GRAPH_CONNECTION_FAILED);
    }
    if (response.status === 404) throw new Error("message not found");
    if (response.status === 401) {
      this.connection.onAuthorizationLost?.(AUTHORIZATION_LOST_MESSAGE);
      throw new Error(GRAPH_CONNECTION_FAILED);
    }
    if (!response.ok) throw new Error(GRAPH_CONNECTION_FAILED);
  }
}

async function collectGraphAttachments(
  attachments: Array<{ id?: string; name?: string; contentType?: string; size?: number; contentBytes?: string }> | undefined,
  loadBytes?: (attachmentId: string) => Promise<Uint8Array | undefined>,
): Promise<{ attachments: AttachmentInfo[]; calendar?: CalendarInvite }> {
  const result: AttachmentInfo[] = [];
  let calendar: CalendarInvite | undefined;
  for (const [index, attachment] of (attachments ?? []).entries()) {
    const name = attachment.name || "attachment";
    const contentType = attachment.contentType || "application/octet-stream";
    let bytes = attachment.contentBytes ? Buffer.from(attachment.contentBytes, "base64") : undefined;
    if (!bytes && attachment.id && loadBytes && (isCalendarPart(contentType, name) || clamavWanted(attachment.size))) {
      const loaded = await loadBytes(attachment.id);
      bytes = loaded ? Buffer.from(loaded) : undefined;
    }
    if (!calendar && bytes && isCalendarPart(contentType, name)) {
      calendar = calendarInviteFromIcs(bytes.toString("utf8")) ?? undefined;
    }
    const scan = bytes ? await verdictFor(bytes) : undefined;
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

function clamavWanted(size: number | undefined): boolean {
  return Boolean((process.env.CLAMAV_HOST ?? "").trim()) && (size ?? 0) > 0 && (size ?? 0) <= 2_000_000;
}
