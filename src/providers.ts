import { ImapFlow, type FetchMessageObject, type MessageStructureObject } from "imapflow";
import { simpleParser } from "mailparser";
import { createTransport } from "nodemailer";
import { createHash, randomUUID } from "node:crypto";
import { calendarInviteFromIcs, isCalendarPart, type CalendarInvite } from "./calendar.js";
import { htmlToText, unsanitizedHtml, type UnsanitizedHtml } from "./html-mail.js";
import { assertSafeMailHostLiteral, createSafeDnsLookup, resolveSafeMailHost } from "./security.js";
import { clamavScannerFromEnv, verdictFor, type AttachmentScan } from "./virus-scan.js";

export type ProviderKind = "gmail" | "outlook" | "imap";
export type FolderRole = "inbox" | "sent" | "archive" | "junk" | "drafts" | "other";
export type SearchOptions = { since?: Date; before?: Date; includeBody?: boolean; limit?: number };
export type OrganizeAction = "mark_read" | "archive" | "junk" | "star" | "unstar" | "move";
export type OrganizeOptions = { destinationMailboxId?: string };

export const ATTACHMENT_BYTE_LIMIT = 10 * 1024 * 1024;
export const ATTACHMENT_TOTAL_LIMIT = 20 * 1024 * 1024;
export const MAX_DRAFT_ATTACHMENTS = 10;

export const ARCHIVE_FOLDER_CANDIDATES = ["Archive", "Archives", "INBOX.Archive"] as const;
export const JUNK_FOLDER_CANDIDATES = ["Junk", "Junk Email", "INBOX.Junk"] as const;

export class MailboxActionError extends Error {
  constructor(
    readonly code: "stub_mailbox" | "folder_missing",
    message: string,
    readonly folders: string[] = [],
  ) {
    super(message);
    this.name = "MailboxActionError";
  }
}

export interface Mailbox {
  id: string;
  displayName: string;
  address: string;
  provider: ProviderKind;
  status: "stub" | "connected";
  connectionId?: string;
  folderRole?: FolderRole;
}

export type AttachmentInfo = {
  name: string;
  contentType: string;
  size: number;
  index?: number;
  downloadable?: boolean;
  scan?: AttachmentScan;
};

export interface MessageSummary {
  id: string;
  mailboxId: string;
  subject: string;
  from: string;
  receivedAt: string;
  labels: string[];
  unread?: boolean;
  starred?: boolean;
  conversationId?: string;
  attachments?: AttachmentInfo[];
}

export interface Message extends MessageSummary {
  to: string[];
  text: string;
  rawHtml?: UnsanitizedHtml;
  attachments?: AttachmentInfo[];
  calendar?: CalendarInvite;
  internetMessageId?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
}

export type DraftAttachmentInput = {
  name: string;
  contentType: string;
  contentBase64: string;
};

export interface DraftInput {
  mailboxId: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  icalendar?: string;
  replyToMessageId?: string;
  replyToMailboxId?: string;
  replyInReplyTo?: string;
  replyReferences?: string[];
  replyThreadId?: string;
  attachments?: DraftAttachmentInput[];
}

export type OutgoingAttachment = {
  filename: string;
  contentType: string;
  content: Buffer;
};

export interface OutgoingMail {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  icalendar?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
  replyToMessageId?: string;
  attachments?: OutgoingAttachment[];
}

export type AttachmentBytes = {
  name: string;
  contentType: string;
  size: number;
  content: Buffer;
};

export class AttachmentTooLargeError extends Error {
  readonly code = "attachment_too_large" as const;
  constructor(readonly limit = ATTACHMENT_BYTE_LIMIT) {
    super(`附件超过 ${Math.round(limit / (1024 * 1024))} MB 上限，不提供下载`);
    this.name = "AttachmentTooLargeError";
  }
}

export type SmtpConnection = {
  host: string;
  port: number;
  user?: string;
  pass: string;
};

export type SmtpSendResult = { providerMessageId: string };

const MAX_REFERENCE_IDS = 20;

export function normalizeMessageId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ").trim();
  if (!unfolded || /[\x00-\x1f\x7f]/.test(unfolded)) return undefined;
  const bracketed = unfolded.match(/<([^<>\s\x00-\x1f\x7f]+)>/);
  if (bracketed?.[1] && bracketed[1].includes("@")) {
    return `<${bracketed[1]}>`;
  }
  if (!/[<>\s]/.test(unfolded) && unfolded.includes("@")) {
    return `<${unfolded}>`;
  }
  return undefined;
}

export function parseMessageIdList(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    const normalized = normalizeMessageId(candidate);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    ids.push(normalized);
  };
  for (const entry of items) {
    if (typeof entry !== "string") continue;
    const unfolded = entry.replace(/\r?\n[ \t]+/g, " ").trim();
    if (!unfolded || /[\x00-\x1f\x7f]/.test(unfolded)) continue;
    const matches = unfolded.match(/<[^<>\s\x00-\x1f\x7f]+>/g);
    if (matches?.length) {
      for (const match of matches) add(match);
    } else {
      for (const token of unfolded.split(/\s+/)) add(token);
    }
  }
  return ids;
}

export function parseHeaderBlock(raw: Buffer | string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const text = (Buffer.isBuffer(raw) ? raw.toString("utf8") : raw).replace(/\r?\n[ \t]+/g, " ");
  for (const line of text.split(/\r?\n/)) {
    const sep = line.indexOf(":");
    if (sep <= 0) continue;
    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();
    if (!key || !value) continue;
    const prev = map.get(key);
    map.set(key, prev ? `${prev} ${value}` : value);
  }
  return map;
}

export function buildReplyHeaders(parent: {
  internetMessageId?: string;
  inReplyTo?: string;
  references?: string[];
}): { inReplyTo?: string; references?: string[] } {
  const inReplyTo = normalizeMessageId(parent.internetMessageId);
  if (!inReplyTo) return {};
  const prior = parent.references?.length
    ? parseMessageIdList(parent.references)
    : parseMessageIdList(parent.inReplyTo);
  const merged = [...prior.filter((id) => id !== inReplyTo), inReplyTo];
  const references =
    merged.length > MAX_REFERENCE_IDS
      ? [merged[0], ...merged.slice(-(MAX_REFERENCE_IDS - 1))]
      : merged;
  return { inReplyTo, references };
}

export function assertSafeMailHeaders(mail: OutgoingMail): void {
  const values = [
    mail.from,
    ...mail.to,
    ...mail.cc,
    ...mail.bcc,
    mail.subject,
    ...(mail.inReplyTo ? [mail.inReplyTo] : []),
    ...(mail.references ?? []),
  ];
  if (values.some((value) => /[\r\n\0]/.test(value))) {
    throw new Error("mail headers must not contain control characters");
  }
}

export type SmtpTransport = (mail: OutgoingMail) => Promise<SmtpSendResult>;

export type SmtpTransportFactory = (connection: SmtpConnection) => SmtpTransport;

export type SendTarget =
  | { kind: "stub" }
  | { kind: "unconfigured"; from: string }
  | { kind: "ready"; from: string; transport: "smtp" | "graph" | "gmail" };

export interface Provider {
  readonly kind: ProviderKind;
  listMailboxes(): Promise<Mailbox[]>;
  search(query: string, mailboxId?: string, options?: SearchOptions): Promise<MessageSummary[]>;
  read(messageId: string, mailboxId?: string): Promise<Message | null>;
  sendTarget?(): SendTarget;
  sendTransport?(factory?: SmtpTransportFactory): SmtpTransport | null;
  organize(
    messageId: string,
    mailboxId: string | undefined,
    action: OrganizeAction,
    options?: OrganizeOptions,
  ): Promise<void>;
  downloadAttachment?(
    messageId: string,
    mailboxId: string | undefined,
    index: number,
  ): Promise<AttachmentBytes | null>;
  listThread?(messageId: string, mailboxId?: string): Promise<MessageSummary[]>;
  matchesMailbox?(mailboxId: string): boolean;
  cacheConnectionId?(): string | undefined;
  cacheVersion?(): string;
  defaultMailboxId?(): string;
}

export type ImapConfig = {
  host: string;
  port: number;
  user: string;
  pass: string;
  idPrefix?: string;
  address?: string;
  archiveFolder?: string;
  junkFolder?: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
};

export interface MailboxSearchError {
  mailboxId: string;
  message: string;
}

abstract class StubProvider implements Provider {
  abstract readonly kind: ProviderKind;

  async listMailboxes(): Promise<Mailbox[]> {
    return [
      {
        id: `${this.kind}-primary`,
        displayName: `${this.kind} primary`,
        address: `${this.kind}@example.invalid`,
        provider: this.kind,
        status: "stub",
        connectionId: this.kind,
        folderRole: "inbox",
      },
    ];
  }

  async search(query: string, mailboxId?: string, _options?: SearchOptions): Promise<MessageSummary[]> {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const result: MessageSummary = {
      id: `${this.kind}-message-001`,
      mailboxId: mailboxId ?? `${this.kind}-primary`,
      subject: "测试站来信：Nx Inbox 试运行",
      from: "sender@example.invalid",
      receivedAt: new Date().toISOString(),
      labels: ["INBOX", "STUB"],
      unread: true,
      attachments: [
        { name: "测试附件.txt", contentType: "text/plain", size: 128 },
      ],
    };
    const body = _options?.includeBody ? "这是示例邮件的正文" : "";
    const haystack = `${result.subject} ${result.from} ${body}`.toLowerCase();
    return terms.length === 0 ||
      terms.every((term) => haystack.includes(term) || term === "stub")
      ? [result]
      : [];
  }

  async read(messageId: string, mailboxId?: string): Promise<Message | null> {
    if (!messageId.startsWith(this.kind)) return null;
    return {
      id: messageId,
      mailboxId: mailboxId ?? `${this.kind}-primary`,
      subject: "Nx Inbox stub message",
      from: "sender@example.invalid",
      to: [`${this.kind}@example.invalid`],
      receivedAt: new Date().toISOString(),
      labels: ["INBOX", "STUB"],
      text: "这是 Nx Inbox 的占位示例邮件。\n\n当前连接为 stub，不会读取真实邮箱内容。",
      conversationId: "stub",
      internetMessageId: `<${messageId}@example.invalid>`,
      attachments: [
        { name: "测试附件.txt", contentType: "text/plain", size: 128 },
      ],
    };
  }

  async downloadAttachment(
    messageId: string,
    _mailboxId?: string,
    index = 0,
  ): Promise<AttachmentBytes | null> {
    if (!messageId.startsWith(this.kind) || index !== 0) return null;
    const content = Buffer.from("这是示例附件，不是真实邮件。");
    if (content.length > ATTACHMENT_BYTE_LIMIT) throw new AttachmentTooLargeError();
    return {
      name: "测试附件.txt",
      contentType: "text/plain",
      size: content.length,
      content,
    };
  }

  async listThread(messageId: string, mailboxId?: string): Promise<MessageSummary[]> {
    const message = await this.read(messageId, mailboxId);
    return message ? [message] : [];
  }

  async send(_draft: DraftInput): Promise<{ providerMessageId: string }> {
    throw new MailboxActionError(
      "stub_mailbox",
      "stub mailbox does not support sending; SMTP delivery is disabled for this provider",
    );
  }

  async organize(
    _messageId: string,
    _mailboxId: string | undefined,
    _action: OrganizeAction,
    _options?: OrganizeOptions,
  ): Promise<void> {
    throw new MailboxActionError(
      "stub_mailbox",
      "stub mailbox does not support organizing; connect a real mailbox first",
    );
  }
}

export class GmailProvider extends StubProvider {
  readonly kind = "gmail" as const;
}
export class OutlookProvider extends StubProvider {
  readonly kind = "outlook" as const;
}

const SENT_FOLDER_CANDIDATES = [
  "Sent",
  "Sent Messages",
  "Sent Items",
  "INBOX.Sent",
  "已发送",
];

function encodeHeaderValue(value: string): string {
  return /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function base64Body(text: string): string {
  return Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/(.{76})/g, "$1\r\n");
}

function base64Buffer(value: Buffer): string {
  return value.toString("base64").replace(/(.{76})/g, "$1\r\n");
}

export function normalizeSubject(subject: string): string {
  let value = subject.trim();
  const prefix = /^(re|fw|fwd|回复|转发)\s*[:：]\s*/i;
  for (let i = 0; i < 6 && prefix.test(value); i += 1) value = value.replace(prefix, "");
  return value.trim().toLowerCase() || "(无主题)";
}

export function folderRoleFor(path: string, specialUse?: string): FolderRole {
  const use = (specialUse ?? "").toLowerCase();
  const name = path.trim().toLowerCase();
  if (use.includes("\\inbox") || ["inbox", "收件箱"].includes(name)) return "inbox";
  if (
    use.includes("\\sent") ||
    [
      "sent",
      "sent messages",
      "sent items",
      "sent mail",
      "inbox.sent",
      "已发送",
      "已发送邮件",
      "已发邮件",
      "已发送夹",
    ].includes(name)
  )
    return "sent";
  if (
    use.includes("\\archive") ||
    ["archive", "archives", "inbox.archive", "归档", "存档"].includes(name)
  )
    return "archive";
  if (
    use.includes("\\junk") ||
    [
      "junk",
      "junk email",
      "junk e-mail",
      "spam",
      "inbox.junk",
      "inbox.spam",
      "垃圾邮件",
      "垃圾箱",
      "垃圾夹",
    ].includes(name)
  )
    return "junk";
  if (
    use.includes("\\drafts") ||
    ["drafts", "draft", "inbox.drafts", "inbox.draft", "草稿", "草稿箱", "草稿夹"].includes(name)
  )
    return "drafts";
  return "other";
}

function safeContentType(value: string): string {
  const cleaned = value.trim();
  return /^[\w.+-]+\/[\w.+-]+$/.test(cleaned) ? cleaned : "application/octet-stream";
}

export function buildSentCopyRaw(mail: OutgoingMail, providerMessageId?: string): string {
  assertSafeMailHeaders(mail);
  const attachments = mail.attachments ?? [];
  const messageId = normalizeMessageId(providerMessageId) ?? `<${randomUUID()}@nx-inbox>`;
  const common = [
    `From: ${mail.from}`,
    `To: ${mail.to.join(", ")}`,
    mail.cc.length ? `Cc: ${mail.cc.join(", ")}` : null,
    mail.bcc.length ? `Bcc: ${mail.bcc.join(", ")}` : null,
    `Subject: ${encodeHeaderValue(mail.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    mail.inReplyTo ? `In-Reply-To: ${mail.inReplyTo}` : null,
    mail.references?.length ? `References: ${mail.references.join(" ")}` : null,
    "MIME-Version: 1.0",
  ].filter((line): line is string => line !== null);
  if (!mail.icalendar && attachments.length === 0) {
    return `${[...common, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64"].join("\r\n")}\r\n\r\n${base64Body(mail.text)}\r\n`;
  }
  if (attachments.length === 0) {
    const boundary = `nx-${randomUUID()}`;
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
    ];
    return `${[...common, `Content-Type: multipart/alternative; boundary="${boundary}"`].join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n`;
  }
  const boundary = `nx-${randomUUID()}`;
  const altBoundary = `nx-${randomUUID()}`;
  const parts = mail.icalendar
    ? [
        `--${boundary}`,
        `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
        "",
        `--${altBoundary}`,
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        base64Body(mail.text),
        `--${altBoundary}`,
        "Content-Type: text/calendar; charset=utf-8; method=REPLY",
        "Content-Transfer-Encoding: base64",
        "",
        base64Body(mail.icalendar),
        `--${altBoundary}--`,
        "",
      ]
    : [
        `--${boundary}`,
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        base64Body(mail.text),
      ];
  for (const attachment of attachments) {
    parts.push(
      `--${boundary}`,
      `Content-Type: ${safeContentType(attachment.contentType)}`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${encodeHeaderValue(attachment.filename)}"`,
      "",
      base64Buffer(attachment.content),
    );
  }
  parts.push(`--${boundary}--`, "");
  return `${[...common, `Content-Type: multipart/mixed; boundary="${boundary}"`].join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n`;
}

export const nodemailerTransportFactory: SmtpTransportFactory = (
  connection,
) => {
  return async (mail) => {
    try {
      assertSafeMailHeaders(mail);
    } catch (error) {
      throw Object.assign(
        error instanceof Error ? error : new Error("invalid mail headers"),
        { definiteNotSent: true },
      );
    }
    const resolved = await resolveSafeMailHost(connection.host);
    const transporter = createTransport({
      host: resolved.address,
      port: connection.port,
      secure: connection.port === 465,
      ...(resolved.servername
        ? {
            servername: resolved.servername,
            tls: { servername: resolved.servername },
          }
        : {}),
      auth:
        connection.user && connection.pass
          ? { user: connection.user, pass: connection.pass }
          : undefined,
    });
    const info = await transporter.sendMail({
      from: mail.from,
      to: mail.to,
      cc: mail.cc,
      bcc: mail.bcc,
      subject: mail.subject,
      text: mail.text,
      ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}),
      ...(mail.references?.length ? { references: mail.references } : {}),
      ...(mail.icalendar
        ? { icalEvent: { method: "REPLY", filename: "reply.ics", content: mail.icalendar } }
        : {}),
      attachments: (mail.attachments ?? []).map((attachment) => ({
        filename: attachment.filename,
        content: attachment.content,
        contentType: attachment.contentType,
      })),
    });
    return { providerMessageId: info.messageId };
  };
};

export type ImapBodyPlan = {
  textPart?: string;
  htmlPart?: string;
  calendarPart?: string;
  attachments: AttachmentInfo[];
  fallbackToSource: boolean;
};

const FAST_PART_THRESHOLD_BYTES = 64 * 1024;

function estimatedDecodedSize(size: number | undefined, encoding: string | undefined): number {
  const raw = typeof size === "number" && Number.isFinite(size) && size > 0 ? size : 0;
  if (!raw) return 0;
  return encoding?.toLowerCase() === "base64" ? Math.floor((raw * 3) / 4) : raw;
}

export function inspectImapBodyStructure(root: MessageStructureObject | undefined): ImapBodyPlan {
  const plan: ImapBodyPlan = { attachments: [], fallbackToSource: false };
  if (!root) {
    plan.fallbackToSource = true;
    return plan;
  }

  const walk = (node: MessageStructureObject) => {
    const type = (node.type || "").toLowerCase();
    if (
      type === "multipart/signed" ||
      type === "multipart/encrypted" ||
      type === "message/rfc822"
    ) {
      plan.fallbackToSource = true;
      return;
    }
    if (node.childNodes?.length) {
      for (const child of node.childNodes) walk(child);
      return;
    }
    const part = node.part;
    const disposition = (node.disposition || "").toLowerCase();
    const filename =
      node.dispositionParameters?.filename ||
      node.parameters?.name ||
      "";
    const isAttachment =
      disposition === "attachment" ||
      (Boolean(filename) && type !== "text/plain" && type !== "text/html") ||
      (disposition !== "inline" &&
        type !== "text/plain" &&
        type !== "text/html" &&
        !type.startsWith("multipart/"));

    if (isCalendarPart(type, filename) && part && !plan.calendarPart) {
      plan.calendarPart = part;
    }

    if (isAttachment) {
      const size = estimatedDecodedSize(node.size, node.encoding);
      plan.attachments.push({
        name: filename || "attachment",
        contentType: type || "application/octet-stream",
        size,
        index: plan.attachments.length,
        downloadable: size <= ATTACHMENT_BYTE_LIMIT,
      });
      return;
    }

    if (!part) return;
    if (type === "text/html" && !plan.htmlPart) {
      plan.htmlPart = part;
    } else if (type === "text/plain" && !plan.textPart) {
      plan.textPart = part;
    }
  };

  walk(root);
  return plan;
}

function selectableImapAttachments<
  T extends { contentDisposition?: string; filename?: string; contentType?: string },
>(attachments: readonly T[]): T[] {
  return attachments.filter((attachment) => {
    const disposition = (attachment.contentDisposition || "").toLowerCase();
    const type = (attachment.contentType || "").toLowerCase().split(";")[0].trim();
    if (disposition === "attachment") return true;
    if (type === "text/plain" || type === "text/html") return false;
    if (attachment.filename) return true;
    return disposition !== "inline";
  });
}

async function decodeMimePart(
  parts: Map<string, Buffer>,
  partId: string | undefined,
): Promise<{ html?: string; text?: string }> {
  if (!partId) return {};
  const body = parts.get(partId);
  if (!body || body.length === 0) return {};
  const mimeHeader = parts.get(`${partId}.mime`) ?? parts.get(`${partId}.MIME`);
  const raw = mimeHeader
    ? Buffer.concat([mimeHeader, Buffer.from("\r\n"), body])
    : body;
  const parsed = await simpleParser(raw);
  return {
    html: typeof parsed.html === "string" ? parsed.html : undefined,
    text: parsed.text ?? undefined,
  };
}

function formatEnvelopeSender(
  entries: Array<{ name?: string; address?: string }> | undefined,
): string {
  if (!entries?.length) return "";
  return entries
    .map((entry) => {
      const address = (entry.address ?? "").trim();
      const name = (entry.name ?? "").trim();
      if (name && address && name !== address) return `${name} <${address}>`;
      return address || name;
    })
    .filter(Boolean)
    .join(", ");
}

export class ImapSmtpProvider extends StubProvider {
  readonly kind = "imap" as const;
  private readonly suppliedConfig?: ImapConfig;
  private readonly idPrefix: string;

  constructor(config?: ImapConfig) {
    super();
    this.suppliedConfig = config;
    this.idPrefix = config?.idPrefix ?? "imap";
  }

  private get config() {
    if (this.suppliedConfig) return this.suppliedConfig;
    const host = process.env.NX_INBOX_IMAP_HOST ?? process.env.IMAP_HOST;
    const user = process.env.NX_INBOX_IMAP_USER ?? process.env.IMAP_USER;
    const pass = process.env.NX_INBOX_IMAP_PASS ?? process.env.IMAP_PASS;
    return host && user && pass
      ? {
          host,
          user,
          pass,
          port: Number(process.env.NX_INBOX_IMAP_PORT ?? process.env.IMAP_PORT ?? 993),
        }
      : null;
  }

  private async withClient<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const config = this.config;
    if (!config) throw new Error("IMAP is not configured");
    let client: ImapFlow;
    try {
      client = this.createClient(config);
    } catch {
      throw new Error("IMAP connection or authentication failed");
    }
    try {
      await client.connect();
      return await fn(client);
    } catch (error) {
      if (error instanceof MailboxActionError) throw error;
      throw new Error("IMAP connection or authentication failed");
    } finally {
      if (client.usable) await client.logout().catch(() => undefined);
    }
  }

  private createClient(config: NonNullable<ImapSmtpProvider["config"]>): ImapFlow {
    assertSafeMailHostLiteral(config.host);
    return new ImapFlow({
      host: config.host,
      port: config.port,
      secure: true,
      tls: { lookup: createSafeDnsLookup({ respectMailHostEnv: true }) },
      auth: { user: config.user, pass: config.pass },
      clientInfo: { name: "Nx Inbox", version: "0.9.0" },
      logger: false,
      disableAutoIdle: true,
      // 163 这类服务商会话限频：卡死的连接必须被超时回收，否则请求无限挂起。
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
    });
  }

  override async listMailboxes(): Promise<Mailbox[]> {
    if (!this.config) return super.listMailboxes();
    return this.withClient(async (client) => {
      const boxes = await client.list();
      return boxes.map((box) => ({
        id: `${this.idPrefix}-${Buffer.from(box.path).toString("base64url")}`,
        displayName: box.path || box.name,
        address: this.suppliedConfig?.address ?? this.config?.user ?? "",
        provider: "imap" as const,
        status: "connected" as const,
        connectionId: this.idPrefix,
        folderRole: folderRoleFor(box.path, box.specialUse),
      }));
    });
  }

  override async search(query: string, mailboxId?: string, options?: SearchOptions): Promise<MessageSummary[]> {
    if (!this.config) return super.search(query, mailboxId, options);
    return this.withClient(async (client) => {
      const path = this.pathFor(mailboxId);
      const lock = await client.getMailboxLock(path);
      try {
        const criteria: Record<string, unknown> = {};
        if (options?.since) criteria.since = options.since;
        if (options?.before) criteria.before = options.before;
        const uids = await client.search(criteria, { uid: true });
        if (!uids || uids.length === 0) return [];
        const maxFetch = Math.max(1, Math.min(500, options?.limit ?? 500));
        const selected = uids.slice(-maxFetch).reverse();
        const items = new Map<number, FetchMessageObject>();
        const chunkSize = 100;
        for (let offset = 0; offset < selected.length; offset += chunkSize) {
          const chunk = selected.slice(offset, offset + chunkSize);
          for await (const item of client.fetch(chunk, { envelope: true, flags: true, internalDate: true }, { uid: true })) {
            if (item && typeof item.uid === "number") items.set(item.uid, item);
          }
        }
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        const includeBody = options?.includeBody === true && terms.length > 0;
        const pending: number[] = [];
        const summaries: MessageSummary[] = [];
        const summaryFor = (item: FetchMessageObject, pathName: string): MessageSummary => {
          const subject = item.envelope?.subject ?? "(无主题)";
          const from = item.envelope?.from?.map((a) => a.address ?? "").filter(Boolean).join(", ") ?? "";
          return {
            id: `${this.idPrefix}-msg-${item.uid}`,
            mailboxId: this.idFor(pathName),
            subject,
            from,
            receivedAt: new Date(item.internalDate ?? Date.now()).toISOString(),
            labels: [pathName, ...(item.flags?.has("\\Seen") ? [] : ["UNREAD"])],
            unread: !item.flags?.has("\\Seen"),
            starred: item.flags?.has("\\Flagged") ?? false,
            conversationId: normalizeSubject(subject),
          };
        };
        for (const uid of selected) {
          const item = items.get(uid);
          if (!item) continue;
          const summary = summaryFor(item, path);
          const haystack = `${summary.subject} ${summary.from}`.toLowerCase();
          const envelopeHit = terms.length === 0 || terms.every((term) => haystack.includes(term));
          if (envelopeHit) summaries.push(summary);
          else if (includeBody) pending.push(uid);
        }
        if (pending.length) {
          const bodies = new Map<number, string>();
          for await (const item of client.fetch(pending, { source: true }, { uid: true })) {
            if (!item?.source || typeof item.uid !== "number") continue;
            try {
              const parsed = await simpleParser(item.source);
              const html = typeof parsed.html === "string" ? htmlToText(parsed.html) : "";
              bodies.set(item.uid, `${parsed.text ?? ""} ${html}`);
            } catch {
              bodies.set(item.uid, "");
            }
          }
          for (const uid of pending) {
            const item = items.get(uid);
            if (!item) continue;
            const summary = summaryFor(item, path);
            const haystack = `${summary.subject} ${summary.from} ${bodies.get(uid) ?? ""}`.toLowerCase();
            if (!terms.every((term) => haystack.includes(term))) continue;
            summaries.push(summary);
          }
        }
        return summaries;
      } finally {
        lock.release();
      }
    });
  }

  override async read(messageId: string, mailboxId?: string): Promise<Message | null> {
    if (!this.config) return super.read(messageId, mailboxId);
    const uid = Number(messageId.replace(`${this.idPrefix}-msg-`, ""));
    if (!Number.isSafeInteger(uid) || uid <= 0) return null;
    return this.withClient(async (client) => {
      const path = this.pathFor(mailboxId);
      const lock = await client.getMailboxLock(path);
      try {
        if (!clamavScannerFromEnv()) {
          const meta = await client.fetchOne(
            String(uid),
            {
              envelope: true,
              flags: true,
              internalDate: true,
              size: true,
              bodyStructure: true,
              headers: ["message-id", "in-reply-to", "references"],
            },
            { uid: true },
          );
          if (!meta) return null;
          const plan = inspectImapBodyStructure(meta.bodyStructure);
          const shouldSkipAttachments =
            !plan.fallbackToSource &&
            Boolean(plan.htmlPart || plan.textPart) &&
            (plan.attachments.length > 0 || (meta.size ?? 0) > FAST_PART_THRESHOLD_BYTES);

          if (shouldSkipAttachments) {
            const wantedParts: string[] = [];
            for (const p of [plan.htmlPart, plan.textPart, plan.calendarPart]) {
              if (p && !wantedParts.includes(p)) {
                wantedParts.push(p, `${p}.mime`);
              }
            }
            const fetched = await client.fetchOne(
              String(uid),
              { bodyParts: wantedParts },
              { uid: true },
            );
            const partMap = fetched && fetched.bodyParts ? fetched.bodyParts : new Map<string, Buffer>();
            const decodedHtml = await decodeMimePart(partMap, plan.htmlPart);
            const decodedText = await decodeMimePart(partMap, plan.textPart);
            const html = decodedHtml.html ?? (plan.htmlPart ? decodedHtml.text : undefined);
            const text = decodedText.text?.trim()
              ? decodedText.text
              : html
                ? htmlToText(html)
                : "";
            if (html || text) {
              let calendar: CalendarInvite | undefined;
              if (plan.calendarPart) {
                const calDecoded = await decodeMimePart(partMap, plan.calendarPart);
                const calRaw = calDecoded.text ?? partMap.get(plan.calendarPart)?.toString("utf8") ?? "";
                calendar = calendarInviteFromIcs(calRaw) ?? undefined;
              }
              if (!calendar && text.includes("BEGIN:VCALENDAR")) {
                calendar = calendarInviteFromIcs(text) ?? undefined;
              }
              const subject = meta.envelope?.subject ?? "(无主题)";
              const headerMap = parseHeaderBlock(meta.headers);
              const internetMessageId = normalizeMessageId(headerMap.get("message-id") ?? meta.envelope?.messageId);
              const inReplyTo = normalizeMessageId(headerMap.get("in-reply-to") ?? meta.envelope?.inReplyTo);
              const references = parseMessageIdList(headerMap.get("references"));
              return {
                id: `${this.idPrefix}-msg-${uid}`,
                mailboxId: this.idFor(path),
                subject,
                from: formatEnvelopeSender(meta.envelope?.from),
                to: (meta.envelope?.to ?? []).map((entry) => entry.address ?? "").filter(Boolean),
                receivedAt: new Date(meta.internalDate ?? meta.envelope?.date ?? Date.now()).toISOString(),
                labels: [path],
                unread: !meta.flags?.has("\\Seen"),
                starred: meta.flags?.has("\\Flagged") ?? false,
                conversationId: normalizeSubject(subject),
                text,
                rawHtml: html ? unsanitizedHtml(html) : undefined,
                attachments: plan.attachments,
                ...(calendar ? { calendar } : {}),
                ...(internetMessageId ? { internetMessageId } : {}),
                ...(inReplyTo ? { inReplyTo } : {}),
                ...(references.length ? { references } : {}),
              };
            }
          }
        }

        const item = await client.fetchOne(String(uid), { source: true, envelope: true, flags: true, internalDate: true }, { uid: true });
        if (!item || !item.source) return null;
        const parsed = await simpleParser(item.source);
        const html = typeof parsed.html === "string" ? parsed.html : undefined;
        const text = parsed.text?.trim() ? parsed.text : html ? htmlToText(html) : "";
        const selectedAttachments = selectableImapAttachments(parsed.attachments);
        const attachments = [];
        let calendar: CalendarInvite | undefined;
        for (const attachment of parsed.attachments) {
          const name = attachment.filename || "attachment";
          const contentType = attachment.contentType || "application/octet-stream";
          if (!calendar && isCalendarPart(contentType, name)) {
            calendar = calendarInviteFromIcs(attachment.content.toString("utf8")) ?? undefined;
          }
        }
        for (const [index, attachment] of selectedAttachments.entries()) {
          const name = attachment.filename || "attachment";
          const contentType = attachment.contentType || "application/octet-stream";
          const scan = await verdictFor(attachment.content);
          attachments.push({
            name,
            contentType,
            size: attachment.size,
            index,
            downloadable: attachment.size <= ATTACHMENT_BYTE_LIMIT,
            ...(scan ? { scan } : {}),
          });
        }
        if (!calendar && text.includes("BEGIN:VCALENDAR")) {
          calendar = calendarInviteFromIcs(text) ?? undefined;
        }
        const internetMessageId = normalizeMessageId(parsed.messageId ?? item.envelope?.messageId);
        const inReplyTo = normalizeMessageId(parsed.inReplyTo ?? item.envelope?.inReplyTo);
        const references = parseMessageIdList(parsed.references);
        return {
          id: `${this.idPrefix}-msg-${uid}`,
          mailboxId: this.idFor(path),
          subject: parsed.subject ?? "(无主题)",
          from: parsed.from?.text ?? "",
          to: parsed.to ? (Array.isArray(parsed.to) ? parsed.to : [parsed.to]).flatMap((v) => v.value.map((a) => a.address ?? "")) : [],
          receivedAt: new Date(item.internalDate ?? parsed.date ?? Date.now()).toISOString(),
          labels: [path],
          unread: !item.flags?.has("\\Seen"),
          starred: item.flags?.has("\\Flagged") ?? false,
          conversationId: normalizeSubject(parsed.subject ?? ""),
          text,
          rawHtml: html ? unsanitizedHtml(html) : undefined,
          attachments,
          ...(calendar ? { calendar } : {}),
          ...(internetMessageId ? { internetMessageId } : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(references.length ? { references } : {}),
        };
      } finally {
        lock.release();
      }
    });
  }

  sendTarget(): SendTarget {
    if (!this.config) return { kind: "stub" };
    const from = this.suppliedConfig?.address ?? this.config.user;
    if (!this.config.smtpHost) return { kind: "unconfigured", from };
    return { kind: "ready", from, transport: "smtp" };
  }

  smtpTransport(factory?: SmtpTransportFactory): SmtpTransport | null {
    if (!this.config || !this.config.smtpHost) return null;
    return (mail) => this.deliverViaSmtp(mail, factory);
  }

  sendTransport(factory?: SmtpTransportFactory): SmtpTransport | null {
    return this.smtpTransport(factory);
  }

  /**
   * 通过该连接自己的 SMTP 提交一次，随后尽力把副本 APPEND 到已发送文件夹。
   * 163 等服务器会把 SMTP 提交自动存入已发送，此时按 Message-ID 查重后跳过
   * APPEND，避免同一封邮件在已发送里出现两份。
   */
  private async deliverViaSmtp(
    mail: OutgoingMail,
    factory?: SmtpTransportFactory,
  ): Promise<SmtpSendResult> {
    const config = this.config;
    if (!config) {
      throw new MailboxActionError(
        "stub_mailbox",
        "stub mailbox does not support sending; connect a real mailbox first",
      );
    }
    if (!config.smtpHost) {
      throw new Error("该邮箱连接未保存 SMTP 主机，无法真实发送");
    }
    const connection: SmtpConnection = {
      host: config.smtpHost,
      port: config.smtpPort ?? 465,
      user: config.smtpUser ?? config.user,
      pass: config.pass,
    };
    const transport = (factory ?? nodemailerTransportFactory)(connection);
    const result = await transport(mail);
    try {
      await this.appendToSentFolder(mail, result.providerMessageId);
    } catch {
    }
    return result;
  }

  private async appendToSentFolder(
    mail: OutgoingMail,
    providerMessageId?: string,
  ): Promise<void> {
    await this.withClient(async (client) => {
      const boxes = await client.list();
      const sent =
        boxes.find((box) => box.specialUse === "\\Sent") ??
        boxes.find((box) => SENT_FOLDER_CANDIDATES.includes(box.path));
      if (!sent) return;
      if (
        providerMessageId &&
        (await this.sentCopyAlreadyStored(client, sent.path, providerMessageId))
      )
        return;
      await client.append(sent.path, buildSentCopyRaw(mail, providerMessageId), ["\\Seen"]);
    });
  }

  private async sentCopyAlreadyStored(
    client: ImapFlow,
    path: string,
    providerMessageId: string,
  ): Promise<boolean> {
    try {
      if (typeof client.search !== "function") return false;
      return await this.withMailboxLock(client, path, async () => {
        const uids = await client.search({
          header: { "message-id": providerMessageId },
        });
        return Array.isArray(uids) && uids.length > 0;
      });
    } catch {
      return false;
    }
  }

  override async downloadAttachment(
    messageId: string,
    mailboxId: string | undefined,
    index: number,
  ): Promise<AttachmentBytes | null> {
    if (!this.config) return super.downloadAttachment(messageId, mailboxId, index);
    const uid = Number(messageId.replace(`${this.idPrefix}-msg-`, ""));
    if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isInteger(index) || index < 0) return null;
    return this.withClient(async (client) => {
      const path = this.pathFor(mailboxId);
      const lock = await client.getMailboxLock(path);
      try {
        const item = await client.fetchOne(String(uid), { source: true }, { uid: true });
        if (!item || !item.source) return null;
        const parsed = await simpleParser(item.source);
        const attachment = selectableImapAttachments(parsed.attachments)[index];
        if (!attachment) return null;
        const content = attachment.content;
        const size = attachment.size || content.length;
        if (size > ATTACHMENT_BYTE_LIMIT || content.length > ATTACHMENT_BYTE_LIMIT)
          throw new AttachmentTooLargeError();
        return {
          name: attachment.filename || "attachment",
          contentType: attachment.contentType || "application/octet-stream",
          size,
          content,
        };
      } finally {
        lock.release();
      }
    });
  }

  override async listThread(messageId: string, mailboxId?: string): Promise<MessageSummary[]> {
    if (!this.config) return super.listThread(messageId, mailboxId);
    const uid = Number(messageId.replace(`${this.idPrefix}-msg-`, ""));
    if (!Number.isSafeInteger(uid) || uid <= 0) return [];
    return this.withClient(async (client) => {
      const path = this.pathFor(mailboxId);
      const target = await this.withMailboxLock(client, path, () =>
        client.fetchOne(String(uid), { envelope: true }, { uid: true }),
      );
      if (!target) return [];
      const key = normalizeSubject(target.envelope?.subject ?? "");
      const threadIds = new Set<string>();
      const targetMsgId = normalizeMessageId(target.envelope?.messageId);
      const targetInReplyTo = normalizeMessageId(target.envelope?.inReplyTo);
      if (targetMsgId) threadIds.add(targetMsgId);
      if (targetInReplyTo) threadIds.add(targetInReplyTo);
      const boxes = await client.list();
      const sent = boxes.find((box) => folderRoleFor(box.path, box.specialUse) === "sent");
      const paths = [path];
      if (sent && sent.path !== path) paths.push(sent.path);
      const candidates: Array<{ summary: MessageSummary; msgId?: string; inReplyTo?: string }> = [];
      for (const folder of paths) {
        const lock = await client.getMailboxLock(folder);
        try {
          const uids = await client.search({}, { uid: true });
          const selected = (Array.isArray(uids) ? uids : []).slice(-200).reverse();
          if (selected.length === 0) continue;
          for await (const item of client.fetch(
            selected,
            { envelope: true, flags: true, internalDate: true },
            { uid: true },
          )) {
            if (!item || typeof item.uid !== "number") continue;
            const subject = item.envelope?.subject ?? "(无主题)";
            candidates.push({
              summary: {
                id: `${this.idPrefix}-msg-${item.uid}`,
                mailboxId: this.idFor(folder),
                subject,
                from: item.envelope?.from?.map((address) => address.address ?? "").filter(Boolean).join(", ") ?? "",
                receivedAt: new Date(item.internalDate ?? Date.now()).toISOString(),
                labels: [folder],
                unread: !item.flags?.has("\\Seen"),
                starred: item.flags?.has("\\Flagged") ?? false,
                conversationId: key,
              },
              msgId: normalizeMessageId(item.envelope?.messageId),
              inReplyTo: normalizeMessageId(item.envelope?.inReplyTo),
            });
          }
        } finally {
          lock.release();
        }
      }
      let expanded = true;
      while (expanded && threadIds.size > 0) {
        expanded = false;
        for (const item of candidates) {
          const linked =
            (item.msgId && threadIds.has(item.msgId)) ||
            (item.inReplyTo && threadIds.has(item.inReplyTo));
          if (!linked) continue;
          if (item.msgId && !threadIds.has(item.msgId)) {
            threadIds.add(item.msgId);
            expanded = true;
          }
          if (item.inReplyTo && !threadIds.has(item.inReplyTo)) {
            threadIds.add(item.inReplyTo);
            expanded = true;
          }
        }
      }
      const hasSubjectKey = key !== "(无主题)";
      const targetMailboxId = this.idFor(path);
      const summaries = candidates
        .filter((item) =>
          (item.summary.id === messageId && item.summary.mailboxId === targetMailboxId) ||
          (hasSubjectKey && normalizeSubject(item.summary.subject) === key) ||
          (item.msgId && threadIds.has(item.msgId)) ||
          (item.inReplyTo && threadIds.has(item.inReplyTo)),
        )
        .map((item) => item.summary);
      const seen = new Set<string>();
      return summaries
        .filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
        .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    });
  }

  override async organize(
    messageId: string,
    mailboxId: string | undefined,
    action: OrganizeAction,
    options?: OrganizeOptions,
  ): Promise<void> {
    if (!this.config) return super.organize(messageId, mailboxId, action, options);
    const uid = Number(messageId.replace(`${this.idPrefix}-msg-`, ""));
    if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error("message not found");
    await this.withClient(async (client) => {
      if (action === "mark_read" || action === "star" || action === "unstar") {
        const flag = action === "mark_read" ? "\\Seen" : "\\Flagged";
        await this.withMailboxLock(client, this.pathFor(mailboxId), () =>
          action === "unstar"
            ? client.messageFlagsRemove(String(uid), [flag], { uid: true })
            : client.messageFlagsAdd(String(uid), [flag], { uid: true }),
        );
        return;
      }
      if (action === "move") {
        const destinationId = options?.destinationMailboxId;
        if (!destinationId) {
          throw new MailboxActionError("folder_missing", "没有指定目标文件夹，邮件保持原位");
        }
        const target = this.pathFor(destinationId);
        const paths = (await client.list()).map((box) => box.path);
        if (!paths.includes(target)) {
          throw new MailboxActionError("folder_missing", "没有找到目标文件夹，邮件保持原位", paths);
        }
        await this.moveToFolder(client, mailboxId, uid, target);
        return;
      }
      const configured = action === "archive" ? this.config?.archiveFolder : this.config?.junkFolder;
      if (configured) {
        await this.moveToFolder(client, mailboxId, uid, configured);
        return;
      }
      const candidates = action === "archive" ? [...ARCHIVE_FOLDER_CANDIDATES] : [...JUNK_FOLDER_CANDIDATES];
      const boxes = await client.list();
      const paths = boxes.map((box) => box.path);
      const target =
        boxes.find((box) => folderRoleFor(box.path, box.specialUse) === action)?.path ??
        candidates.find((name) => paths.includes(name));
      if (!target) {
        throw new MailboxActionError(
          "folder_missing",
          `没有找到可用的${action === "archive" ? "归档" : "垃圾箱"}文件夹（尝试过：${candidates.join("、")}），邮件保持原位`,
          candidates,
        );
      }
      await this.moveToFolder(client, mailboxId, uid, target);
    });
  }

  private async moveToFolder(client: ImapFlow, mailboxId: string | undefined, uid: number, target: string): Promise<void> {
    await this.withMailboxLock(client, this.pathFor(mailboxId), () =>
      client.messageMove(String(uid), target, { uid: true }),
    );
  }

  private async withMailboxLock<T>(
    client: ImapFlow,
    path: string,
    fn: (lock: { release(): void }) => Promise<T>,
  ): Promise<T> {
    const lock = await client.getMailboxLock(path);
    try {
      return await fn(lock);
    } finally {
      lock.release();
    }
  }

  private pathFor(mailboxId?: string): string {
    if (!mailboxId) return "INBOX";
    const encoded = mailboxId.replace(`${this.idPrefix}-`, "");
    try { return Buffer.from(encoded, "base64url").toString("utf8") || "INBOX"; }
    catch { return "INBOX"; }
  }

  private idFor(path: string): string {
    return `${this.idPrefix}-${Buffer.from(path).toString("base64url")}`;
  }

  matchesMailbox(mailboxId: string): boolean {
    return mailboxId.startsWith(`${this.idPrefix}-`);
  }

  cacheConnectionId(): string | undefined {
    return this.config ? this.idPrefix : undefined;
  }

  cacheVersion(): string {
    const cfg = this.config;
    if (!cfg) return "";
    return createHash("sha256")
      .update(`${cfg.host}:${cfg.port}:${cfg.user}:${cfg.pass}`)
      .digest("hex")
      .slice(0, 16);
  }

  defaultMailboxId(): string {
    return this.idFor("INBOX");
  }
}

export class ProviderRegistry {
  private readonly providers: Provider[];
  constructor(userImap: ImapConfig[] = [], includeStubs = true, includeEnvironment = true, extraProviders: Provider[] = []) {
    const envHost = process.env.NX_INBOX_IMAP_HOST ?? process.env.IMAP_HOST;
    const envUser = process.env.NX_INBOX_IMAP_USER ?? process.env.IMAP_USER;
    const envPass = process.env.NX_INBOX_IMAP_PASS ?? process.env.IMAP_PASS;
    const envPort = Number(process.env.NX_INBOX_IMAP_PORT ?? process.env.IMAP_PORT ?? 993);
    const envAlreadyIncluded = userImap.some((config) =>
      config.host === envHost && config.user === envUser && config.pass === envPass && config.port === envPort,
    );
    this.providers = [
      ...(includeStubs ? [new GmailProvider(), new OutlookProvider()] : []),
      ...(includeStubs || (includeEnvironment && envHost && envUser && envPass && !envAlreadyIncluded) ? [new ImapSmtpProvider()] : []),
      ...userImap.map((config) => new ImapSmtpProvider(config)),
      ...extraProviders,
    ];
  }

  listProviders(): readonly Provider[] {
    return this.providers;
  }

  async listMailboxes(): Promise<Mailbox[]> {
    const results = await Promise.allSettled(
      this.providers.map(async (provider) => provider.listMailboxes()),
    );
    const successful = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    if (successful.length === 0 && results.length > 0) {
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    }
    return successful.flat();
  }

  findProviderForMailbox(mailboxId: string): Provider | undefined {
    return (
      this.providers.find((candidate) => candidate.matchesMailbox?.(mailboxId)) ??
      this.providers.find((candidate) =>
        (!candidate.matchesMailbox || candidate.matchesMailbox(`${candidate.kind}-`)) &&
        (mailboxId === candidate.kind || mailboxId.startsWith(`${candidate.kind}-`)),
      )
    );
  }

  private providerForMailbox(mailboxId: string): Provider {
    const provider = this.findProviderForMailbox(mailboxId);
    if (!provider) throw new Error(`unknown mailbox: ${mailboxId}`);
    return provider;
  }

  async sendTargetFor(mailboxId: string): Promise<SendTarget | null> {
    const provider = this.findProviderForMailbox(mailboxId);
    if (!provider) return null;
    return provider.sendTarget?.() ?? { kind: "stub" };
  }

  smtpTransportFor(
    mailboxId: string,
    factory?: SmtpTransportFactory,
  ): SmtpTransport | null {
    const provider = this.findProviderForMailbox(mailboxId);
    return provider?.sendTransport?.(factory) ?? null;
  }

  async search(query: string, mailboxId?: string, options?: SearchOptions): Promise<MessageSummary[]> {
    if (mailboxId)
      return this.providerForMailbox(mailboxId).search(query, mailboxId, options);
    const results = await Promise.all(
      this.providers.map((provider) => provider.search(query, undefined, options)),
    );
    return results.flat();
  }

  async searchAcross(
    query: string,
    options?: SearchOptions,
  ): Promise<{
    messages: MessageSummary[];
    mailboxErrors: MailboxSearchError[];
  }> {
    const settled = await Promise.allSettled(
      this.providers.map(async (provider) => ({
        provider,
        messages: await provider.search(query, undefined, options),
      })),
    );
    const messages = settled.flatMap((result) =>
      result.status === "fulfilled" ? result.value.messages : [],
    );
    const mailboxErrors = settled.flatMap((result, index) =>
      result.status === "rejected"
        ? [
            {
              mailboxId: `${this.providers[index].kind}-primary`,
              message:
                result.reason instanceof Error
                  ? result.reason.message
                  : "搜索失败",
            },
          ]
        : [],
    );
    return { messages, mailboxErrors };
  }

  async hasMailbox(mailboxId: string): Promise<boolean> {
    const provider = this.findProviderForMailbox(mailboxId);
    if (!provider) return false;
    return (await provider.listMailboxes()).some((mailbox) => mailbox.id === mailboxId);
  }

  async resolveMailboxId(mailboxId: string): Promise<string | null> {
    const trimmed = mailboxId.trim();
    if (!trimmed) return null;
    const direct = this.findProviderForMailbox(trimmed);
    if (direct) {
      const mailboxes = await direct.listMailboxes();
      if (mailboxes.some((mailbox) => mailbox.id === trimmed)) return trimmed;
    }
    const byConnection = this.providers.find(
      (candidate) => candidate.cacheConnectionId?.() === trimmed,
    );
    if (byConnection) {
      const mailboxes = await byConnection.listMailboxes();
      return (
        mailboxes.find((mailbox) => mailbox.folderRole === "inbox")?.id ??
        mailboxes[0]?.id ??
        null
      );
    }
    let all: Mailbox[];
    try {
      all = await this.listMailboxes();
    } catch {
      return null;
    }
    const matched = all.filter((mailbox) => mailbox.connectionId === trimmed);
    if (!matched.length) return null;
    return (
      matched.find((mailbox) => mailbox.folderRole === "inbox")?.id ??
      matched[0]?.id ??
      null
    );
  }

  async read(messageId: string, mailboxId?: string): Promise<Message | null> {
    const provider = mailboxId
      ? this.providerForMailbox(mailboxId)
      : this.providers.find((item) => item.matchesMailbox?.(messageId) || messageId.startsWith(item.kind));
    return provider ? provider.read(messageId, mailboxId) : null;
  }

  async downloadAttachment(
    messageId: string,
    mailboxId: string | undefined,
    index: number,
  ): Promise<AttachmentBytes | null> {
    const provider = mailboxId
      ? this.providerForMailbox(mailboxId)
      : this.providers.find((item) => item.matchesMailbox?.(messageId) || messageId.startsWith(item.kind));
    if (!provider?.downloadAttachment) return null;
    return provider.downloadAttachment(messageId, mailboxId, index);
  }

  async listThread(messageId: string, mailboxId?: string): Promise<MessageSummary[]> {
    const provider = mailboxId
      ? this.providerForMailbox(mailboxId)
      : this.providers.find((item) => item.matchesMailbox?.(messageId) || messageId.startsWith(item.kind));
    if (!provider?.listThread) return [];
    return provider.listThread(messageId, mailboxId);
  }

  async organize(
    messageId: string,
    mailboxId: string | undefined,
    action: OrganizeAction,
    options?: OrganizeOptions,
  ): Promise<void> {
    const provider = mailboxId
      ? this.providerForMailbox(mailboxId)
      : this.providers.find((item) => item.matchesMailbox?.(messageId) || messageId.startsWith(item.kind));
    if (!provider) throw new Error(`unknown mailbox: ${mailboxId ?? messageId}`);
    return provider.organize(messageId, mailboxId, action, options);
  }
}
