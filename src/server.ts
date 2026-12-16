import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { sanitizeHtml, type SanitizedHtml } from "./html-mail.js";
import {
  DEFAULT_MAX_JSON_BYTES,
  DRAFT_MAX_JSON_BYTES,
  PayloadTooLargeError,
  applySecurityHeaders,
  isCrossSiteMutation,
  readJsonBody,
} from "./security.js";
import {
  attachmentClaimCode,
  contentRuleCode,
  DUPLICATE_WINDOW_MS,
  OUTBOUND_RULE_MESSAGES,
} from "./outbound-rules.js";
import {
  ATTACHMENT_BYTE_LIMIT,
  AttachmentTooLargeError,
  buildReplyHeaders,
  DraftInput,
  MailboxActionError,
  ProviderRegistry,
  type AttachmentInfo,
  type DraftAttachmentInput,
  type Message,
  type OrganizeAction,
  type SmtpTransportFactory,
} from "./providers.js";
import { levelAllows, isRejectReason, type MailboxLevel } from "./access-policy.js";
import {
  accessibleConnectionIdsForUser,
  accountBearerIdentity,
  accountIdentity,
  accountProviders,
  accountRoutes,
  allowlistForConnection,
  approvalRecipientsForMailbox,
  connectImapMailbox,
  connectionAddress,
  connectionIdForMailbox,
  connectionIdsAtLevel,
  connectionOwner,
  currentSessionContext,
  deleteMailboxConnection,
  findUserIdByEmail,
  initializeAccounts,
  isAdmin,
  listUserMailboxConnections,
  mailboxAccessFor,
  mailboxLevelFor,
  mailboxIsBound,
  providerForUserConnection,
  quotaOverrideForConnection,
  readDryRunOverride,
  readSendPolicy,
  registerMailboxChangeListener,
  registerMailboxGrantChangedListener,
  registerSessionRevokedListener,
  registerSessionRotatedListener,
  saveSendPolicy,
  setMailboxConnectionEnabled,
  signatureForConnection,
  startOAuthConnect,
  updateImapMailbox,
  userEmail,
  watchableConnectionsForUsers,
  type OAuthProviderName,
} from "./accounts.js";
import { applySignatureToDraftText } from "./signature.js";
import { AuditLog } from "./audit-log.js";
import {
  DraftStore,
  DraftStoreUnavailableError,
  DraftValidationError,
  IdempotencyConflictError,
  type DraftListItem,
  type DraftSnapshot,
  type DraftStatus,
  type PreparedDraft,
} from "./draft-store.js";
import { parseHourlyLimit, SendGuard, type SubmitOutcome } from "./send-guard.js";
import { guardConfigFileAtStartup } from "./config-guard.js";
import { ClaimStore, closeClaimStore } from "./claims.js";
import { buildCalendarReply, calendarInviteFromIcs, type CalendarResponse } from "./calendar.js";
import {
  assertSafeWebhookUrl,
  buildWebhookTestPayload,
  deliverSignedWebhook,
  emitWebhook,
  isWebhookEventName,
  WEBHOOK_EVENTS,
  webhookBody,
  WebhookUrlError,
  type DeliverOptions,
  type WebhookEvent,
  type WebhookEventName,
} from "./webhook.js";
import { WebhookStore } from "./webhook-store.js";
import { MailWatcher, type MailWatcherDeps } from "./mail-watcher.js";
import { MailCache } from "./mail-cache.js";
import {
  isMobilePushEventName,
  isMobilePushTransport,
  MOBILE_PUSH_EVENTS,
  MobilePushDispatcher,
  MobilePushStore,
  parseQuietHours,
  presentMobilePushSubscription,
  type MobilePushDeliverOptions,
  type MobilePushEventName,
} from "./mobile-push.js";
import { MobileEventHub } from "./mobile-events.js";
import { reviewOutboundDraft } from "./llm-review.js";
import { verdictFor } from "./virus-scan.js";
import { GMAIL_CONNECTION_FAILED } from "./gmail-provider.js";
import { GRAPH_CONNECTION_FAILED } from "./graph-provider.js";

type Scope = "read" | "draft" | "send" | "organize";
type JsonRpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};
type JsonBody = Record<string, unknown>;

const port = Number(process.env.PORT ?? 8000);
const publicBaseName = (process.env.NX_INBOX_PUBLIC_BASE ?? "/nx-inbox").replace(
  /^\/+|\/+$/g,
  "",
);
const publicBase = publicBaseName ? `/${publicBaseName}` : "";
const auditPath =
  process.env.NX_INBOX_AUDIT_PATH ?? "/var/lib/nx-inbox/audit.sqlite";

export type AuditSink = (record: {
  at: string;
  action: string;
  tool: string;
  actor: string;
  metadata: string;
}) => void;

const AUDIT_METADATA_KEYS = [
  "draftId",
  "messageId",
  "replyToMessageId",
  "mailboxId",
  "connectionId",
  "provider",
  "status",
  "enabled",
  "to",
  "action",
  "outcome",
  "reason",
  "actor",
] as const;

export function sanitizeAuditMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const key of AUDIT_METADATA_KEYS) {
    if (key in metadata) sanitized[key] = metadata[key];
  }
  return sanitized;
}

const DRAFT_LIST_STATUSES = new Set<DraftStatus>([
  "prepared",
  "sending",
  "send_unknown",
  "sent",
  "rejected",
  "expired",
]);

const AUDIT_QUERY_ACTIONS = new Set([
  "message_read",
  "draft_prepared",
  "draft_rejected",
  "send_dry_run",
  "send_submitted",
  "send_rejected",
  "organize",
  "mailbox_connected",
  "mailbox_updated",
  "mailbox_state_changed",
  "mailbox_deleted",
]);

async function openAuditBackend(): Promise<{ sink: AuditSink; log: AuditLog | null }> {
  try {
    const log = await AuditLog.open(auditPath);
    console.log("audit backend: sqlite");
    return { sink: (record) => log.write(record), log };
  } catch (error) {
    return { sink: fallbackAuditSink(error), log: null };
  }
}

function fallbackAuditSink(error: unknown): AuditSink {
  const fallback = process.env.NX_INBOX_AUDIT_FALLBACK ?? "jsonl";
  if (fallback === "memory") {
    const records: unknown[] = [];
    console.warn("better-sqlite3 unavailable; audit backend: memory");
    return (record) => {
      records.push(record);
    };
  }
  const jsonlPath =
    process.env.NX_INBOX_AUDIT_JSONL_PATH ?? `${auditPath}.jsonl`;
  mkdirSync(dirname(jsonlPath), { recursive: true });
  console.warn(
    `better-sqlite3 unavailable; audit backend: jsonl (${error instanceof Error ? error.message : "load failed"})`,
  );
  return (record) =>
    appendFileSync(jsonlPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function credentialsKeyFromEnv(): Buffer {
  const encoded = process.env.NX_INBOX_CREDENTIALS_KEY ?? "";
  if (!encoded) return Buffer.alloc(0);
  return /^[a-f0-9]{64}$/i.test(encoded)
    ? Buffer.from(encoded, "hex")
    : Buffer.from(encoded, "base64");
}

async function openConfiguredDraftStore(): Promise<DraftStore | null> {
  const authPath = process.env.NX_INBOX_AUTH_PATH;
  const key = credentialsKeyFromEnv();
  if (!authPath || key.length !== 32) return null;
  try {
    return await DraftStore.open(authPath, key);
  } catch {
    return null;
  }
}

const tools = [
  {
    name: "list_mailboxes",
    description: "List configured mailbox connections.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "search",
    description: "Search messages by subject and sender. Set includeBody to also match each message's plain text.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        mailboxId: { type: "string" },
        includeBody: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read",
    description: "Read one message as plain text, with attachment metadata but not attachment bytes.",
    inputSchema: {
      type: "object",
      required: ["messageId"],
      properties: {
        messageId: { type: "string" },
        mailboxId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "prepare_draft",
    description:
      "Create a server-side draft snapshot in Nx Inbox (not synced to the remote Drafts folder). mailboxId accepts either a folder id or a connectionId. Sending requires a separate confirmed send call.",
    inputSchema: {
      type: "object",
      required: ["mailboxId", "to", "subject", "text", "idempotency_key"],
      properties: {
        mailboxId: {
          type: "string",
          description: "Folder id or connectionId from list_mailboxes / list_mailbox_connections.",
        },
        to: { type: "array", items: { type: "string" } },
        cc: { type: "array", items: { type: "string" } },
        bcc: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        text: { type: "string" },
        idempotency_key: { type: "string" },
        replyToMessageId: {
          type: "string",
          description:
            "Optional messageId to reply to within the same mailbox connection. Validated when preparing the draft; sets In-Reply-To / References headers (and provider thread linkage for Gmail/Outlook) on send.",
        },
        replyToMailboxId: {
          type: "string",
          description:
            "Optional folder mailboxId of the message being replied to when it lives in another folder of the same mailbox connection.",
        },
        includeSignature: {
          type: "boolean",
          description:
            "Whether to append the mailbox's configured signature (defaults to the mailbox signature setting). Pass true or false to override per draft. In replies, placed at the end of this reply's body before quoted text.",
        },
        attachments: {
          type: "array",
          items: {
            type: "object",
            required: ["name", "contentBase64"],
            properties: {
              name: { type: "string" },
              contentType: { type: "string" },
              contentBase64: { type: "string" },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "download_attachment",
    description: "Download one attachment's bytes when it is within the size limit. The audit log does not store the bytes.",
    inputSchema: {
      type: "object",
      required: ["messageId", "mailboxId", "index"],
      properties: {
        messageId: { type: "string" },
        mailboxId: { type: "string" },
        index: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_thread",
    description: "List the messages in the same conversation as one message.",
    inputSchema: {
      type: "object",
      required: ["messageId"],
      properties: {
        messageId: { type: "string" },
        mailboxId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_draft",
    description: "Read the immutable server-side draft snapshot.",
    inputSchema: {
      type: "object",
      required: ["draftId"],
      properties: { draftId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "send",
    description:
      "Send a previously prepared draft with send scope; dry-run is respected.",
    inputSchema: {
      type: "object",
      required: ["draftId", "confirmed"],
      properties: {
        draftId: { type: "string" },
        confirmed: { type: "boolean", const: true },
        dryRun: {
          type: "boolean",
          description: "Dry-run this submission only. Does not change the global switch.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "organize",
    description: "Mark read, star, unstar, archive, junk, or move to another folder. Permanent delete is not available.",
    inputSchema: {
      type: "object",
      required: ["messageId", "mailboxId", "action"],
      properties: {
        messageId: { type: "string" },
        mailboxId: { type: "string" },
        action: {
          type: "string",
          enum: ["mark_read", "archive", "junk", "star", "unstar", "move"],
        },
        destinationMailboxId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "claim_messages",
    description: "Lease unread-first inbox messages for one consumer. Other consumers skip active leases.",
    inputSchema: {
      type: "object",
      required: ["consumer"],
      properties: {
        consumer: { type: "string" },
        mailboxId: { type: "string" },
        limit: { type: "number" },
        leaseSeconds: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "complete_claim",
    description: "Finish a lease. Only the consumer that holds it can complete it.",
    inputSchema: {
      type: "object",
      required: ["consumer", "claimId"],
      properties: {
        consumer: { type: "string" },
        claimId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "prepare_calendar_reply",
    description: "Create a human-reviewed draft that replies to a calendar invite. It does not send.",
    inputSchema: {
      type: "object",
      required: ["messageId", "mailboxId", "response", "idempotency_key"],
      properties: {
        messageId: { type: "string" },
        mailboxId: { type: "string" },
        response: { type: "string", enum: ["accept", "decline", "tentative"] },
        idempotency_key: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_mailbox_connections",
    description: "List your configured IMAP and OAuth mailbox connections, connection status, SMTP status, and OAuth provider availability. Personal access token only; never returns passwords or secrets.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "connect_imap_mailbox",
    description: "Connect and verify an IMAP mailbox using a regular password or app-specific authorization code (e.g. QQ/163 授权码), with optional SMTP settings. Personal access token only.",
    inputSchema: {
      type: "object",
      required: ["host", "username", "password"],
      properties: {
        host: { type: "string", description: "IMAP server hostname." },
        port: { type: "integer", minimum: 1, maximum: 65535, description: "IMAP port (defaults to 993)." },
        username: { type: "string", description: "IMAP login username (usually the full email address)." },
        password: { type: "string", description: "Mailbox password or app-specific authorization code (stored encrypted, never returned)." },
        address: { type: "string", description: "Email address for this connection (defaults to username)." },
        smtp_host: { type: "string", description: "Optional SMTP server hostname for outbound mail." },
        smtp_port: { type: "integer", minimum: 1, maximum: 65535, description: "Optional SMTP port (defaults to 465 when smtp_host is set)." },
        smtp_username: { type: "string", description: "Optional SMTP login username (defaults to IMAP username)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "update_imap_mailbox",
    description: "Update an owned IMAP mailbox connection (host, port, username, password or app-specific authorization code, or SMTP settings) and re-probe IMAP. Pass empty string or null for smtp_host/smtp_username (or null for smtp_port) to clear SMTP. Personal access token only.",
    inputSchema: {
      type: "object",
      required: ["connectionId"],
      properties: {
        connectionId: { type: "string", description: "Owned IMAP connection ID." },
        host: { type: "string", description: "Updated IMAP server hostname." },
        port: { type: "integer", minimum: 1, maximum: 65535, description: "Updated IMAP port." },
        username: { type: "string", description: "Updated IMAP login username." },
        password: { type: "string", description: "Updated password or app-specific authorization code (keeps existing secret if omitted)." },
        smtp_host: { type: ["string", "null"], description: "Updated SMTP server hostname; pass empty string or null to clear SMTP." },
        smtp_port: { type: ["integer", "null"], minimum: 1, maximum: 65535, description: "Updated SMTP port (defaults to 465 when enabling SMTP); pass null to clear." },
        smtp_username: { type: ["string", "null"], description: "Updated SMTP login username; pass empty string or null to clear." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "start_oauth_connect",
    description: "Generate an OAuth authorization URL for Google, Microsoft 365 (microsoft), or personal Outlook.com (outlook). Personal access token only.",
    inputSchema: {
      type: "object",
      required: ["provider"],
      properties: {
        provider: {
          type: "string",
          enum: ["google", "microsoft", "outlook"],
          description: "OAuth provider: google, microsoft, or outlook.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_mailbox_enabled",
    description: "Enable or disable an owned IMAP or OAuth mailbox connection. Personal access token only.",
    inputSchema: {
      type: "object",
      required: ["connectionId", "enabled"],
      properties: {
        connectionId: { type: "string", description: "Owned IMAP or OAuth connection ID." },
        enabled: { type: "boolean", description: "True to enable, false to disable." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "delete_mailbox_connection",
    description: "Delete an owned IMAP or OAuth mailbox connection. Requires explicit confirmed: true. Personal access token only.",
    inputSchema: {
      type: "object",
      required: ["connectionId", "confirmed"],
      properties: {
        connectionId: { type: "string", description: "Owned IMAP or OAuth connection ID to delete." },
        confirmed: { type: "boolean", const: true, description: "Must be boolean true to confirm deletion." },
      },
      additionalProperties: false,
    },
  },
];

const MAILBOX_CONFIG_TOOLS = new Set([
  "list_mailbox_connections",
  "connect_imap_mailbox",
  "update_imap_mailbox",
  "start_oauth_connect",
  "set_mailbox_enabled",
  "delete_mailbox_connection",
]);

function canManageMailboxes(identity: { userId?: string; boundMailboxIds?: string[] }): identity is { userId: string } {
  return Boolean(identity.userId) && identity.boundMailboxIds === undefined;
}

const TOOL_SCOPES: Record<string, Scope> = {
  list_mailboxes: "read",
  search: "read",
  read: "read",
  download_attachment: "read",
  list_thread: "read",
  prepare_draft: "draft",
  get_draft: "draft",
  send: "send",
  organize: "organize",
  claim_messages: "read",
  complete_claim: "read",
  prepare_calendar_reply: "draft",
};

function toolsForIdentity(identity: {
  scopes: Set<Scope>;
  userId?: string;
  boundMailboxIds?: string[];
}): typeof tools {
  return tools.filter((tool) => {
    if (MAILBOX_CONFIG_TOOLS.has(tool.name)) return canManageMailboxes(identity);
    return identity.scopes.has(TOOL_SCOPES[tool.name] ?? "read");
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function scopeError(
  res: ServerResponse,
  identity: { scopes: Set<Scope> } | null,
  scope: Scope,
): boolean {
  if (!identity) {
    json(res, 401, {
      ok: false,
      error: "unauthorized",
      message: "请提供 Bearer token",
    });
    return true;
  }
  if (!identity.scopes.has(scope)) {
    json(res, 403, {
      ok: false,
      error: "missing_scope",
      scope,
      message: `当前 token 缺少 ${scope} 权限，请使用独立发送口令`,
    });
    return true;
  }
  return false;
}

async function openConfiguredWebhookStore(): Promise<WebhookStore | null> {
  const authPath = process.env.NX_INBOX_AUTH_PATH;
  const key = credentialsKeyFromEnv();
  if (!authPath || key.length !== 32) return null;
  try {
    return await WebhookStore.open(authPath, key);
  } catch {
    return null;
  }
}

async function openConfiguredMailCache(now: () => Date): Promise<MailCache | null> {
  const explicit = (process.env.NX_INBOX_CACHE_PATH ?? "").trim();
  if (explicit === "off" || explicit === "disabled") return null;
  const authPath = process.env.NX_INBOX_AUTH_PATH;
  const cachePath = explicit || (authPath ? join(dirname(authPath), "mail-cache.sqlite") : "");
  if (!cachePath) return null;
  try {
    return await MailCache.open(cachePath, { now });
  } catch {
    return null;
  }
}

async function openConfiguredMobilePushStore(): Promise<MobilePushStore | null> {
  const authPath = process.env.NX_INBOX_AUTH_PATH;
  const key = credentialsKeyFromEnv();
  if (!authPath || key.length !== 32) return null;
  try {
    return await MobilePushStore.open(authPath, key);
  } catch {
    return null;
  }
}

type AppContext = {
  now: () => Date;
  providers: ProviderRegistry;
  store: DraftStore | null;
  webhookStore: WebhookStore | null;
  webhookDeliverOptions?: DeliverOptions;
  pendingWebhooks: Set<Promise<void>>;
  webhookAbort: AbortController;
  closing: boolean;
  mobilePushStore: MobilePushStore | null;
  mobilePushDispatcher: MobilePushDispatcher | null;
  mobilePushDeliverOptions?: MobilePushDeliverOptions;
  mobileEventHub: MobileEventHub | null;
  mailWatcher: MailWatcher | null;
  mailCache: MailCache | null;
  sendGuard: SendGuard | null;
  smtpTransportFactory?: SmtpTransportFactory;
  auditLog: AuditLog | null;
  audit: (record: {
    at: string;
    action: string;
    tool: string;
    actor: string;
    metadata: string;
  }) => void;
};

function auditRecord(
  ctx: AppContext,
  actor: string,
  action: string,
  tool: string,
  metadata: Record<string, unknown> = {},
): void {
  ctx.audit({
    at: ctx.now().toISOString(),
    action,
    tool,
    actor,
    metadata: JSON.stringify(sanitizeAuditMetadata(metadata)),
  });
}

class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

type SendExecution =
  | {
      ok: true;
      value:
        | { draftId: string; sent: false; dryRun: true; status: "prepared" }
        | { draftId: string; sent: true; providerMessageId: string };
    }
  | { ok: false; code: string; message: string };

async function executeSend(
  ctx: AppContext,
  actor: string,
  draft: DraftSnapshot,
  registry: ProviderRegistry,
  options: { forceDryRun?: boolean } = {},
): Promise<SendExecution> {
  const draftId = draft.id;
  if (!ctx.store || !ctx.sendGuard) throw new DraftStoreUnavailableError();
  const target = draft.status === "prepared" ? await registry.sendTargetFor(draft.mailboxId) : null;
  const transport =
    target?.kind === "ready"
      ? registry.smtpTransportFor(draft.mailboxId, ctx.smtpTransportFactory)
      : null;
  const snapshotFrom = draft.status === "prepared" ? await mailboxAddress(ctx, draft.owner, registry, draft.mailboxId) : "";
  const connectionId = connectionIdForMailbox(draft.mailboxId);
  const quota = quotaOverrideForConnection(connectionId);
  const outcome: SubmitOutcome = await ctx.sendGuard.submit({
    owner: draft.owner,
    actor,
    draft,
    snapshotFrom,
    target,
    transport,
    allowlist: allowlistForConnection(connectionId),
    ...(typeof quota === "number"
      ? { mailboxQuota: { hourlyLimit: quota, key: connectionId ?? draft.mailboxId } }
      : {}),
    forceDryRun: options.forceDryRun === true,
    reviewFailOpen:
      (process.env.NX_INBOX_LLM_REVIEW_FAIL_OPEN ?? "").trim().toLowerCase() === "true",
    reviewOnTopic: async () =>
      reviewOutboundDraft(
        {
          subject: draft.subject,
          text: draft.text,
          replyToMessageId: draft.replyToMessageId,
          mailboxId: draft.replyToMailboxId ?? draft.mailboxId,
        },
        async (messageId, mailboxId) => (await registry.read(messageId, mailboxId))?.text,
      ),
  });
  notifySendWebhook(ctx, actor, draft, outcome);
  switch (outcome.kind) {
    case "dry-run":
      return {
        ok: true,
        value: { draftId, sent: false, dryRun: true, status: "prepared" },
      };
    case "sent":
      publishDraftStatusEvent(ctx, "draft.sent", draft);
      return {
        ok: true,
        value: { draftId, sent: true, providerMessageId: outcome.providerMessageId },
      };
    case "already-sent":
      return {
        ok: true,
        value: { draftId, sent: true, providerMessageId: outcome.providerMessageId },
      };
    case "in-progress":
      return {
        ok: false,
        code: "send_in_progress",
        message: "该草稿正在提交中，请稍后查看发送结果",
      };
    case "send-unknown":
      return {
        ok: false,
        code: "send_outcome_unknown",
        message: "上游投递结果未知，已锁定防重发，请先到已发送文件夹核对后再决定是否重新起草",
      };
    case "rejected":
      return { ok: false, code: outcome.code, message: outcome.message };
  }
}

const ORGANIZE_ACTIONS: OrganizeAction[] = ["mark_read", "archive", "junk", "star", "unstar", "move"];

function organizeFailure(
  ctx: AppContext,
  actor: string,
  metadata: { messageId: string; mailboxId: string; action: OrganizeAction | string },
  reason: string,
): void {
  auditRecord(ctx, actor, "organize", "organize", {
    ...metadata,
    outcome: "failed",
    reason,
  });
}

async function organizeMessage(
  ctx: AppContext,
  identity: { actor: string; userId?: string },
  args: Record<string, unknown>,
  registry: ProviderRegistry,
): Promise<{ ok: true; action: OrganizeAction; messageId: string; mailboxId: string }> {
  const messageId = String(args.messageId ?? "");
  const mailboxId = String(args.mailboxId ?? "");
  if (!messageId || !mailboxId) {
    organizeFailure(ctx, identity.actor, { messageId, mailboxId, action: String(args.action ?? "") }, "invalid_request");
    throw new ToolError("invalid_request", "organize 需要 messageId 与 mailboxId");
  }
  if (typeof args.action !== "string" || !ORGANIZE_ACTIONS.includes(args.action as OrganizeAction)) {
    organizeFailure(ctx, identity.actor, { messageId, mailboxId, action: String(args.action ?? "") }, "invalid_action");
    throw new ToolError(
      "invalid_action",
      "organize 支持 mark_read、archive、junk、star、unstar、move，不支持永久删除",
    );
  }
  const action = args.action as OrganizeAction;
  const destinationMailboxId =
    typeof args.destinationMailboxId === "string" ? args.destinationMailboxId : "";
  if (action === "move" && !destinationMailboxId) {
    organizeFailure(ctx, identity.actor, { messageId, mailboxId, action }, "invalid_request");
    throw new ToolError("invalid_request", "移动需要 destinationMailboxId，邮件保持原位");
  }
  try {
    if (identity.userId) {
      const connectionId = connectionIdForMailbox(mailboxId);
      const messageConnectionId = connectionIdForMailbox(messageId);
      if (!connectionId || connectionId !== messageConnectionId || !registry.findProviderForMailbox(mailboxId)) {
        throw new ToolError("mailbox_forbidden", "邮箱与邮件必须属于同一条已授权连接");
      }
      assertMailboxLevel(identity, messageConnectionId, "organize");
      if (action === "move") {
        assertMailboxLevel(identity, destinationMailboxId, "organize");
        if (connectionIdForMailbox(destinationMailboxId) !== connectionId || !registry.findProviderForMailbox(destinationMailboxId)) {
          throw new ToolError("mailbox_forbidden", "目标文件夹必须属于同一条已授权连接");
        }
      }
    }
    assertMailboxLevel(identity, mailboxId, "organize");
    await registry.organize(
      messageId,
      mailboxId,
      action,
      destinationMailboxId ? { destinationMailboxId } : undefined,
    );
  } catch (error) {
    if (error instanceof ToolError) {
      organizeFailure(ctx, identity.actor, { messageId, mailboxId, action }, error.code);
      throw error;
    }
    if (error instanceof MailboxActionError) {
      organizeFailure(ctx, identity.actor, { messageId, mailboxId, action }, error.code);
      throw new ToolError(
        error.code,
        error.message,
        error.folders.length ? { folders: error.folders } : undefined,
      );
    }
    const message = error instanceof Error ? error.message : "internal error";
    if (message.startsWith("unknown mailbox") || message.startsWith("message not found")) {
      organizeFailure(ctx, identity.actor, { messageId, mailboxId, action }, "not_found");
      throw new ToolError("not_found", "邮箱或邮件不存在");
    }
    organizeFailure(ctx, identity.actor, { messageId, mailboxId, action }, "error");
    throw new ToolError("organize_failed", message);
  }
  ctx.mailCache?.applyOrganize(
    identity.userId ?? "system",
    mailboxId,
    messageId,
    action,
    destinationMailboxId || undefined,
  );
  auditRecord(ctx, identity.actor, "organize", "organize", {
    messageId,
    mailboxId,
    action,
    outcome: "ok",
  });
  return { ok: true, action, messageId, mailboxId };
}

function toolErrorStatus(code: string): number {
  if (code === "not_found") return 404;
  if (code === "folder_missing" || code === "lease_expired") return 409;
  if (code === "attachment_too_large") return 413;
  if (code === "consumer_mismatch" || code === "mailbox_forbidden" || code === "infected_attachment") return 403;
  if (code === "claim_store_unavailable") return 503;
  return 400;
}

let claimStorePromise: Promise<ClaimStore | null> | undefined;
let claimStorePath: string | undefined;

function openClaimStore(): Promise<ClaimStore | null> {
  const path = process.env.NX_INBOX_AUTH_PATH;
  if (!path) return Promise.resolve(null);
  if (!claimStorePromise || claimStorePath !== path) {
    claimStorePath = path;
    claimStorePromise = ClaimStore.open(path);
  }
  return claimStorePromise;
}

function parseConsumer(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const consumer = value.trim();
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(consumer)) return null;
  return consumer;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

const MAX_PENDING_WEBHOOKS = 256;

function abortableWebhookSleep(signal: AbortSignal): (ms: number) => Promise<void> {
  return (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
    });
}

function publishDraftStatusEvent(
  ctx: AppContext,
  event: "draft.sent" | "draft.rejected",
  draft: { id: string; owner: string; mailboxId: string },
): void {
  if (!ctx.mobileEventHub) return;
  const recipients = new Set<string>(approvalRecipientsForMailbox(draft.mailboxId, ""));
  if (draft.owner) recipients.add(draft.owner);
  const at = ctx.now().toISOString();
  for (const uid of recipients) {
    ctx.mobileEventHub.publish(uid, event, {
      resourceId: draft.id,
      mailboxId: draft.mailboxId,
      at,
    });
  }
}

function enqueueOutboundWebhook(
  ctx: AppContext,
  event: WebhookEvent,
  ownerUserId?: string,
): void {
  if (ctx.closing || ctx.pendingWebhooks.size >= MAX_PENDING_WEBHOOKS) return;
  const task = dispatchOutboundWebhook(ctx, event, ownerUserId)
    .catch(() => undefined)
    .finally(() => {
      ctx.pendingWebhooks.delete(task);
    });
  ctx.pendingWebhooks.add(task);
}

async function dispatchOutboundWebhook(
  ctx: AppContext,
  event: WebhookEvent,
  ownerUserId?: string,
): Promise<void> {
  await emitWebhook(event);
  if (ctx.closing || !ctx.webhookStore) return;
  const connectionId = connectionIdForMailbox(event.mailboxId);
  let targets;
  try {
    targets = ctx.webhookStore.listActiveTargetsForEvent(event.event, {
      ...(ownerUserId ? { userId: ownerUserId } : {}),
      connectionId,
    });
  } catch {
    return;
  }
  if (!targets.length) return;
  const bodyText = webhookBody(event);
  const deliverOptions: DeliverOptions = {
    sleep: abortableWebhookSleep(ctx.webhookAbort.signal),
    ...ctx.webhookDeliverOptions,
    now: ctx.now,
  };
  await Promise.allSettled(
    targets.map(async (target) => {
      if (ctx.closing) return;
      const delivery = await deliverSignedWebhook(
        { url: target.url, secret: target.secret },
        event.event,
        bodyText,
        deliverOptions,
      );
      if (ctx.closing) return;
      try {
        ctx.webhookStore?.recordDelivery({
          id: delivery.deliveryId,
          webhookId: target.id,
          userId: target.userId,
          event: event.event,
          mailboxId: event.mailboxId,
          draftId: event.draftId,
          status: delivery.ok ? "ok" : "failed",
          httpStatus: delivery.httpStatus,
          attempts: delivery.attempts,
          durationMs: delivery.durationMs,
          errorCode: delivery.errorCode,
          now: ctx.now(),
        });
      } catch {
      }
    }),
  );
}

function notifySendWebhook(
  ctx: AppContext,
  actor: string,
  draft: DraftSnapshot,
  outcome: SubmitOutcome,
): void {
  const base = {
    at: ctx.now().toISOString(),
    actor,
    draftId: draft.id,
    mailboxId: draft.mailboxId,
  };
  if (outcome.kind === "dry-run") {
    enqueueOutboundWebhook(ctx, { event: "send.dry_run", ...base }, draft.owner);
    return;
  }
  if (outcome.kind === "sent") {
    enqueueOutboundWebhook(
      ctx,
      {
        event: "send.submitted",
        ...base,
        providerMessageId: outcome.providerMessageId,
      },
      draft.owner,
    );
    return;
  }
  if (outcome.kind === "send-unknown") {
    enqueueOutboundWebhook(
      ctx,
      { event: "send.failed", ...base, reason: "send_outcome_unknown" },
      draft.owner,
    );
    return;
  }
  if (outcome.kind === "rejected" && outcome.code === "send_failed") {
    enqueueOutboundWebhook(
      ctx,
      { event: "send.failed", ...base, reason: "send_failed" },
      draft.owner,
    );
  }
}

async function claimInbox(
  ctx: AppContext,
  identity: { actor: string },
  args: Record<string, unknown>,
  registry: ProviderRegistry,
): Promise<{ claims: Array<{ claimId: string; messageId: string; mailboxId: string; consumer: string; leasedUntil: string }> }> {
  const consumer = parseConsumer(args.consumer);
  if (!consumer) {
    throw new ToolError("invalid_request", "领取需要 1 到 64 位的 consumer，只能包含字母、数字、_、.、:、-");
  }
  const store = await openClaimStore();
  if (!store) throw new ToolError("claim_store_unavailable", "领取库暂不可用，请检查 NX_INBOX_AUTH_PATH");
  const mailboxId = typeof args.mailboxId === "string" ? args.mailboxId : "";
  const found = mailboxId
    ? await registry.search("", mailboxId)
    : (await registry.searchAcross("")).messages;
  const ordered = [
    ...found.filter((message) => message.unread),
    ...found.filter((message) => !message.unread),
  ];
  const claims = store.claim({
    actor: identity.actor,
    consumer,
    candidates: ordered.slice(0, 50).map((message) => ({
      messageId: message.id,
      mailboxId: message.mailboxId,
    })),
    now: ctx.now(),
    leaseMs: clampNumber(args.leaseSeconds, 120, 30, 900) * 1000,
    limit: clampNumber(args.limit, 10, 1, 25),
  });
  return { claims };
}

async function completeInboxClaim(
  ctx: AppContext,
  identity: { actor: string; boundMailboxIds?: string[] },
  args: Record<string, unknown>,
): Promise<{ ok: true; claimId: string; status: "completed" }> {
  const consumer = parseConsumer(args.consumer);
  if (!consumer) {
    throw new ToolError("invalid_request", "完成领取需要与领取时相同的 consumer");
  }
  const claimId = String(args.claimId ?? "");
  if (!claimId) throw new ToolError("invalid_request", "缺少 claimId");
  const store = await openClaimStore();
  if (!store) throw new ToolError("claim_store_unavailable", "领取库暂不可用，请检查 NX_INBOX_AUTH_PATH");
  const result = store.complete({ actor: identity.actor, consumer, claimId, now: ctx.now(), mailboxAllowed: (mailboxId) => mailboxIsBound(identity, mailboxId) });
  if (result === "not_found") throw new ToolError("not_found", "领取不存在");
  if (result === "consumer_mismatch") throw new ToolError("consumer_mismatch", "这份租约属于其他消费者");
  if (result === "lease_expired") throw new ToolError("lease_expired", "租约已过期，请重新领取");
  return { ok: true, claimId, status: "completed" };
}

async function prepareCalendarReply(
  ctx: AppContext,
  identity: { actor: string; userId?: string },
  args: Record<string, unknown>,
  registry: ProviderRegistry,
  source: "web" | "mcp",
): Promise<PreparedDraft> {
  const messageId = String(args.messageId ?? "");
  const mailboxId = String(args.mailboxId ?? "");
  const response = String(args.response ?? "");
  if (!messageId || !mailboxId || !["accept", "decline", "tentative"].includes(response)) {
    throw new ToolError("invalid_request", "日历回复需要 messageId、mailboxId 和 accept、decline 或 tentative");
  }
  const message = await registry.read(messageId, mailboxId);
  if (!message) throw new ToolError("not_found", "邮件不存在");
  const invite = message.calendar ?? calendarInviteFromIcs(message.text ?? "");
  if (!invite?.organizer) {
    throw new ToolError("calendar_not_found", "这封邮件里没有可回复的日历邀请");
  }
  const from = await mailboxAddress(ctx, identity.userId ?? "system", registry, mailboxId);
  const verb = response === "accept" ? "接受" : response === "decline" ? "拒绝" : "暂定";
  const summary = invite.summary || "日历邀请";
  return prepareDraft(ctx, identity, {
    mailboxId,
    to: [invite.organizer],
    subject: `${verb}：${summary}`,
    text: `日历回复：${verb}「${summary}」。确认后才会发出。`,
    icalendar: buildCalendarReply(invite, response as CalendarResponse, from || invite.attendee || "attendee@localhost"),
    replyToMessageId: message.id,
    replyToMailboxId: message.mailboxId,
    includeSignature: false,
    idempotency_key: args.idempotency_key,
  }, registry, source);
}

async function downloadAttachment(
  ctx: AppContext,
  identity: { actor: string },
  args: Record<string, unknown>,
  registry: ProviderRegistry,
): Promise<{ name: string; contentType: string; size: number; contentBase64: string }> {
  const messageId = String(args.messageId ?? "");
  const mailboxId = String(args.mailboxId ?? "");
  const index = Number(args.index);
  if (!messageId || !mailboxId || !Number.isInteger(index) || index < 0) {
    auditRecord(ctx, identity.actor, "message_read", "download_attachment", {
      messageId,
      mailboxId,
      outcome: "failed",
      reason: "invalid_request",
    });
    throw new ToolError("invalid_request", "下载附件需要 messageId、mailboxId 和序号");
  }
  try {
    const file = await registry.downloadAttachment(messageId, mailboxId, index);
    if (!file) {
      auditRecord(ctx, identity.actor, "message_read", "download_attachment", {
        messageId,
        mailboxId,
        outcome: "failed",
        reason: "not_found",
      });
      throw new ToolError("not_found", "附件不存在");
    }
    const scan = await verdictFor(file.content);
    if (scan?.status === "infected") {
      auditRecord(ctx, identity.actor, "message_read", "download_attachment", {
        messageId,
        mailboxId,
        outcome: "failed",
        reason: "infected",
      });
      throw new ToolError("infected_attachment", "附件未通过病毒扫描，已阻止下载");
    }
    auditRecord(ctx, identity.actor, "message_read", "download_attachment", {
      messageId,
      mailboxId,
      outcome: "ok",
    });
    return {
      name: file.name,
      contentType: file.contentType,
      size: file.size,
      contentBase64: file.content.toString("base64"),
    };
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if (error instanceof AttachmentTooLargeError) {
      auditRecord(ctx, identity.actor, "message_read", "download_attachment", {
        messageId,
        mailboxId,
        outcome: "failed",
        reason: "too_large",
      });
      throw new ToolError("attachment_too_large", error.message);
    }
    throw error;
  }
}

function effectiveDryRun(): boolean {
  const fromEnv = (process.env.NX_INBOX_SEND_DRY_RUN ?? "true").toLowerCase() === "true";
  const override = readDryRunOverride();
  return override === null ? fromEnv : override;
}

function assertMailboxLevel(
  identity: { userId?: string },
  mailboxId: string,
  needed: MailboxLevel,
): void {
  if (!identity.userId) return;
  const access = mailboxAccessFor(identity.userId, mailboxId);
  if (access.kind === "unmanaged") {
    if (needed !== "organize") return;
    throw new ToolError("mailbox_forbidden", "你没有该邮箱的相应权限");
  }
  if (levelAllows(access.level, needed)) return;
  throw new ToolError("mailbox_forbidden", "你没有该邮箱的相应权限");
}

async function prepareDraft(
  ctx: AppContext,
  identity: { actor: string; userId?: string; boundMailboxIds?: readonly string[] },
  args: Record<string, unknown>,
  registry: ProviderRegistry,
  source: "web" | "mcp",
): Promise<PreparedDraft> {
  if (!ctx.store) throw new DraftStoreUnavailableError();
  if (args.replyToMessageId !== undefined && args.replyToMessageId !== null && typeof args.replyToMessageId !== "string") {
    throw new ToolError("invalid_request", "replyToMessageId 必须是字符串");
  }
  if (args.replyToMailboxId !== undefined && args.replyToMailboxId !== null && typeof args.replyToMailboxId !== "string") {
    throw new ToolError("invalid_request", "replyToMailboxId 必须是字符串");
  }
  if (args.includeSignature !== undefined && typeof args.includeSignature !== "boolean") {
    throw new ToolError("invalid_request", "includeSignature 必须是布尔值");
  }
  const rawReplyToMessageId = typeof args.replyToMessageId === "string" ? args.replyToMessageId : "";
  const replyToMessageId = rawReplyToMessageId.trim();
  if (rawReplyToMessageId.length > 0 && !replyToMessageId) {
    throw new ToolError("invalid_request", "replyToMessageId 不能为空白");
  }
  if (replyToMessageId.length > 200) {
    throw new ToolError("invalid_request", "replyToMessageId 过长");
  }
  const rawReplyToMailboxId = typeof args.replyToMailboxId === "string" ? args.replyToMailboxId : "";
  const replyToMailboxIdArg = rawReplyToMailboxId.trim();
  if (rawReplyToMailboxId.length > 0 && !replyToMailboxIdArg) {
    throw new ToolError("invalid_request", "replyToMailboxId 不能为空白");
  }
  if (replyToMailboxIdArg.length > 200) {
    throw new ToolError("invalid_request", "replyToMailboxId 过长");
  }
  if (replyToMailboxIdArg && !replyToMessageId) {
    throw new ToolError("invalid_request", "指定 replyToMailboxId 时必须同时提供 replyToMessageId");
  }
  const icalendar = typeof args.icalendar === "string" && args.icalendar.includes("BEGIN:VCALENDAR")
    ? args.icalendar
    : "";
  const input: DraftInput = {
    mailboxId: String(args.mailboxId ?? ""),
    to: Array.isArray(args.to) ? args.to.map(String) : [],
    cc: Array.isArray(args.cc) ? args.cc.map(String) : [],
    bcc: Array.isArray(args.bcc) ? args.bcc.map(String) : [],
    subject: String(args.subject ?? ""),
    text: String(args.text ?? ""),
    attachments: parseDraftAttachments(args.attachments),
    ...(icalendar ? { icalendar } : {}),
  };
  const idempotencyKey =
    typeof args.idempotency_key === "string" ? args.idempotency_key : "";
  const dryRun = effectiveDryRun();
  const ownerKey = identity.userId ?? "system";
  const resolvedMailboxId =
    ctx.mailCache?.resolveCachedMailboxId(ownerKey, registry, input.mailboxId) ??
    (await registry.resolveMailboxId(input.mailboxId));
  if (!resolvedMailboxId) throw new Error("unknown mailbox");
  input.mailboxId = resolvedMailboxId;
  assertMailboxLevel(identity, input.mailboxId, "draft");
  if (replyToMessageId) {
    let replyMailboxId = input.mailboxId;
    if (replyToMailboxIdArg) {
      const resolvedReplyMailbox =
        ctx.mailCache?.resolveCachedMailboxId(ownerKey, registry, replyToMailboxIdArg) ??
        (await registry.resolveMailboxId(replyToMailboxIdArg));
      if (!resolvedReplyMailbox) {
        throw new ToolError("not_found", "回复目标邮箱不存在");
      }
      replyMailboxId = resolvedReplyMailbox;
    }
    const draftConnId = connectionIdForMailbox(input.mailboxId);
    const replyBoxConnId = connectionIdForMailbox(replyMailboxId);
    const replyMsgConnId = connectionIdForMailbox(replyToMessageId);
    if (
      (draftConnId && replyBoxConnId && draftConnId !== replyBoxConnId) ||
      (draftConnId && replyMsgConnId && draftConnId !== replyMsgConnId)
    ) {
      throw new ToolError("mailbox_forbidden", "回复的原邮件必须属于同一条已授权邮箱连接");
    }
    const draftProvider = registry.findProviderForMailbox(input.mailboxId);
    const replyBoxProvider = registry.findProviderForMailbox(replyMailboxId);
    const replyMsgProvider = registry.findProviderForMailbox(replyToMessageId);
    if (
      (draftProvider && replyBoxProvider && draftProvider !== replyBoxProvider) ||
      (draftProvider && replyMsgProvider && draftProvider !== replyMsgProvider)
    ) {
      throw new ToolError("mailbox_forbidden", "回复的原邮件必须属于同一条已授权邮箱连接");
    }
    if (!mailboxIsBound(identity, replyMailboxId)) {
      throw new ToolError("mailbox_forbidden", "你没有该邮箱的相应权限");
    }
    assertMailboxLevel(identity, replyMailboxId, "read");
    let original = ctx.mailCache
      ? await ctx.mailCache.read(ownerKey, registry, replyToMessageId, replyMailboxId)
      : await registry.read(replyToMessageId, replyMailboxId);
    if (!original && !replyToMailboxIdArg && ctx.mailCache) {
      const cachedSummary = ctx.mailCache.getCachedMessageSummary(ownerKey, replyToMessageId);
      if (cachedSummary?.mailboxId && cachedSummary.mailboxId !== replyMailboxId) {
        const cachedConnId = connectionIdForMailbox(cachedSummary.mailboxId);
        const cachedProvider = registry.findProviderForMailbox(cachedSummary.mailboxId);
        const sameConn = !draftConnId || !cachedConnId || draftConnId === cachedConnId;
        const sameProvider = !draftProvider || !cachedProvider || draftProvider === cachedProvider;
        if (sameConn && sameProvider && mailboxIsBound(identity, cachedSummary.mailboxId)) {
          assertMailboxLevel(identity, cachedSummary.mailboxId, "read");
          original = await ctx.mailCache.read(
            ownerKey,
            registry,
            replyToMessageId,
            cachedSummary.mailboxId,
          );
          if (original) replyMailboxId = cachedSummary.mailboxId;
        }
      }
    }
    if (!original) {
      throw new ToolError("not_found", "回复的原邮件不存在");
    }
    const replyHeaders = buildReplyHeaders(original);
    input.replyToMessageId = original.id;
    input.replyToMailboxId = original.mailboxId || replyMailboxId;
    if (replyHeaders.inReplyTo) input.replyInReplyTo = replyHeaders.inReplyTo;
    if (replyHeaders.references?.length) input.replyReferences = replyHeaders.references;
    if (original.threadId) input.replyThreadId = original.threadId;
  }
  if (input.text.trim()) {
    const sig = signatureForConnection(connectionIdForMailbox(input.mailboxId));
    input.text = applySignatureToDraftText(input.text, sig, {
      ...(typeof args.includeSignature === "boolean"
        ? { includeSignature: args.includeSignature }
        : {}),
    });
  }
  const prepared = ctx.store.createDraft({
    owner: identity.actor,
    input,
    idempotencyKey,
    now: ctx.now(),
    dryRun,
    source,
  });
  auditRecord(ctx, identity.actor, "draft_prepared", "prepare_draft", {
    draftId: prepared.draftId,
    mailboxId: input.mailboxId,
    to: input.to,
    ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
  });
  if (prepared.created === true) {
    const at = ctx.now().toISOString();
    if (source === "mcp" && identity.userId) {
      ctx.mobileEventHub?.publish(identity.userId, "draft.prepared", {
        resourceId: prepared.draftId,
        mailboxId: input.mailboxId,
        expiresAt: prepared.expiresAt,
        at,
      });
      try {
        await ctx.mobilePushDispatcher?.dispatchToUser(identity.userId, "draft.prepared", {
          resourceId: prepared.draftId,
          expiresAt: prepared.expiresAt,
        });
      } catch {
      }
    }
    const recipients = approvalRecipientsForMailbox(input.mailboxId, identity.userId ?? "");
    if (recipients.length > 0) {
      for (const recipientId of recipients) {
        ctx.mobileEventHub?.publish(recipientId, "approval.requested", {
          resourceId: prepared.draftId,
          mailboxId: input.mailboxId,
          expiresAt: prepared.expiresAt,
          at,
        });
      }
      try {
        await ctx.mobilePushDispatcher?.dispatchToUsers(recipients, "approval.requested", {
          resourceId: prepared.draftId,
          expiresAt: prepared.expiresAt,
        });
      } catch {
      }
    }
  }
  return prepared;
}

function draftListPayload(
  draft: DraftListItem,
  from: string,
): Record<string, unknown> {
  return {
    id: draft.id,
    mailboxId: draft.mailboxId,
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    createdAt: draft.createdAt,
    expiresAt: draft.expiresAt,
    dryRun: draft.dryRun,
    from,
    status: draft.status,
    source: draft.source,
  };
}

async function resolveMailboxAddresses(
  ctx: AppContext,
  ownerKey: string,
  registry: ProviderRegistry,
  mailboxIds: Iterable<string>,
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set([...mailboxIds].filter(Boolean))];
  const addresses = new Map<string, string>();
  if (uniqueIds.length === 0) return addresses;

  const missing: string[] = [];
  for (const mailboxId of uniqueIds) {
    const connectionId = connectionIdForMailbox(mailboxId);
    const localAddress = connectionId ? connectionAddress(connectionId) : "";
    if (localAddress) {
      addresses.set(mailboxId, localAddress);
    } else {
      missing.push(mailboxId);
    }
  }
  if (missing.length === 0) return addresses;

  const boxes = ctx.mailCache
    ? await ctx.mailCache.listMailboxes(ownerKey, registry)
    : await registry.listMailboxes();
  for (const box of boxes) {
    if (!addresses.has(box.id)) addresses.set(box.id, box.address);
  }
  return addresses;
}

async function approvalItems(
  ctx: AppContext,
  ownerKey: string,
  drafts: DraftListItem[],
  registry: ProviderRegistry,
): Promise<Array<Record<string, unknown>>> {
  if (drafts.length === 0) return [];
  const addresses = await resolveMailboxAddresses(
    ctx,
    ownerKey,
    registry,
    drafts.map((draft) => draft.mailboxId),
  );
  const ownerEmails = new Map<string, string>();
  return drafts.map((draft) => {
    let ownerEmail = ownerEmails.get(draft.owner);
    if (ownerEmail === undefined) {
      ownerEmail = userEmail(draft.owner);
      ownerEmails.set(draft.owner, ownerEmail);
    }
    return {
      id: draft.id,
      mailboxId: draft.mailboxId,
      to: draft.to,
      cc: draft.cc,
      bcc: draft.bcc,
      subject: draft.subject,
      createdAt: draft.createdAt,
      expiresAt: draft.expiresAt,
      dryRun: draft.dryRun,
      from: addresses.get(draft.mailboxId) ?? "",
      status: draft.status,
      source: draft.source,
      owner: draft.owner,
      ownerEmail,
      rejectReason: draft.rejectReason,
    };
  });
}

function truncatePreviewText(value: string, maxLength = 60): string {
  const clean = value.replace(/[\r\n]+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1)}…`;
}

function parseInstant(value: string | null): string | null | "invalid" {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "invalid";
  return date.toISOString();
}

function parseDraftAttachments(value: unknown): DraftAttachmentInput[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new DraftValidationError("附件格式不正确");
  return value.map((item) => {
    if (!item || typeof item !== "object") throw new DraftValidationError("附件格式不正确");
    const record = item as { name?: unknown; contentType?: unknown; contentBase64?: unknown };
    if (typeof record.name !== "string" || typeof record.contentBase64 !== "string")
      throw new DraftValidationError("附件需要文件名和内容");
    return {
      name: record.name,
      contentType: typeof record.contentType === "string" ? record.contentType : "application/octet-stream",
      contentBase64: record.contentBase64,
    };
  });
}

function presentAttachments(attachments: AttachmentInfo[] | undefined): AttachmentInfo[] {
  return (attachments ?? []).map((attachment, index) => ({
    name: attachment.name,
    contentType: attachment.contentType,
    size: attachment.size,
    index: attachment.index ?? index,
    downloadable: (attachment.size ?? 0) <= ATTACHMENT_BYTE_LIMIT,
    ...(attachment.scan ? { scan: attachment.scan } : {}),
  }));
}

type PresentedMessage = Omit<Message, "rawHtml"> & { html?: SanitizedHtml };

function presentMessage(message: Message, includeHtml: boolean): PresentedMessage {
  const { rawHtml, ...rest } = message;
  const html = includeHtml && rawHtml ? sanitizeHtml(rawHtml) : undefined;
  return {
    ...rest,
    text: message.text,
    attachments: presentAttachments(message.attachments),
    ...(html ? { html } : {}),
  };
}

function attachmentMeta(draft: DraftSnapshot): Array<{ name: string; contentType: string; size: number }> {
  return (draft.attachments ?? []).map((attachment) => ({
    name: attachment.name,
    contentType: attachment.contentType,
    size: Buffer.from(attachment.contentBase64, "base64").length,
  }));
}

function draftPayload(
  draft: DraftSnapshot,
  from: string,
): Record<string, unknown> {
  return {
    id: draft.id,
    mailboxId: draft.mailboxId,
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    text: draft.text,
    attachments: attachmentMeta(draft),
    createdAt: draft.createdAt,
    expiresAt: draft.expiresAt,
    dryRun: draft.dryRun,
    from,
    status: draft.status,
    ...(draft.replyToMessageId ? { replyToMessageId: draft.replyToMessageId } : {}),
    ...(draft.replyInReplyTo ? { inReplyTo: draft.replyInReplyTo } : {}),
    ...(draft.replyReferences?.length ? { references: draft.replyReferences } : {}),
    ...(draft.replyThreadId ? { threadId: draft.replyThreadId } : {}),
    rejectReason: draft.rejectReason ?? null,
  };
}

function quotaFor(
  ctx: AppContext,
  owner: string,
  mailboxId: string,
): { limit: number; used: number; remaining: number } {
  const since = new Date(ctx.now().getTime() - 60 * 60 * 1000);
  const connectionId = connectionIdForMailbox(mailboxId);
  const override = quotaOverrideForConnection(connectionId);
  if (typeof override === "number" && ctx.store) {
    const used = ctx.store.submissionsSinceMailbox(connectionId ?? mailboxId, since);
    return { limit: override, used, remaining: Math.max(0, override - used) };
  }
  const limit = parseHourlyLimit(process.env.NX_INBOX_SEND_HOURLY_LIMIT);
  const used = ctx.store ? ctx.store.submissionsSince(owner, since) : 0;
  return { limit, used, remaining: Math.max(0, limit - used) };
}

function ruleWarnings(ctx: AppContext, owner: string, draft: DraftSnapshot): Array<{ code: string; message: string }> {
  if (draft.status !== "prepared") return [];
  const warnings: Array<{ code: string; message: string }> = [];
  const content = contentRuleCode(draft);
  if (content) warnings.push({ code: content, message: OUTBOUND_RULE_MESSAGES[content] });
  const claimed = attachmentClaimCode({
    subject: draft.subject,
    text: draft.text,
    attachmentCount: draft.attachments?.length ?? 0,
  });
  if (claimed) warnings.push({ code: claimed, message: OUTBOUND_RULE_MESSAGES[claimed] });
  if (
    ctx.store?.hasRecentExactDuplicate(
      owner,
      draft.id,
      new Date(ctx.now().getTime() - DUPLICATE_WINDOW_MS),
    )
  ) {
    warnings.push({ code: "duplicate", message: OUTBOUND_RULE_MESSAGES.duplicate });
  }
  return warnings;
}

const SEND_FAILURES: Record<string, string> = {
  quota_exceeded: "本小时发送配额已用尽",
  from_mismatch: "发件人与该连接已授权的地址不一致",
  smtp_not_configured: "该连接未配置 SMTP，无法发送",
  stub_mailbox: "示例邮箱不能发送",
  empty_body: OUTBOUND_RULE_MESSAGES.empty_body,
  leftover_placeholder: OUTBOUND_RULE_MESSAGES.leftover_placeholder,
  duplicate: OUTBOUND_RULE_MESSAGES.duplicate,
  claimed_attachment: OUTBOUND_RULE_MESSAGES.claimed_attachment,
  send_outcome_unknown: "上游投递结果未知，已锁定防重发，请先到已发送文件夹核对后再决定是否重新起草",
};

function sendFailureMessage(code: string, message: string): string {
  return SEND_FAILURES[code] ?? message;
}

function viewDraft(
  store: DraftStore,
  identity: { actor: string; userId?: string; boundMailboxIds?: string[] },
  draftId: string,
  now: Date,
): { draft: DraftSnapshot | null; status: 200 | 403 | 404 } {
  const own = store.getDraft(identity.actor, draftId, now);
  if (own && !mailboxIsBound(identity, own.mailboxId)) return { draft: null, status: 404 };
  if (own) return { draft: own, status: 200 };
  if (!identity.userId) return { draft: null, status: 404 };
  const draft = store.getDraftById(draftId, now);
  if (!draft || !mailboxIsBound(identity, draft.mailboxId)) return { draft: null, status: 404 };
  const level = mailboxLevelFor(identity.userId, draft.mailboxId);
  if (level === "none") return { draft: null, status: 404 };
  if (!levelAllows(level, "confirm")) return { draft: null, status: 403 };
  return { draft, status: 200 };
}

function canConfirm(identity: { userId?: string }, draft: DraftSnapshot): boolean {
  if (!identity.userId) return true;
  return levelAllows(mailboxLevelFor(identity.userId, draft.mailboxId), "confirm");
}

async function mailboxAddress(
  ctx: AppContext,
  ownerKey: string,
  registry: ProviderRegistry,
  mailboxId: string,
): Promise<string> {
  if (!mailboxId) return "";
  const connectionId = connectionIdForMailbox(mailboxId);
  const localAddress = connectionId ? connectionAddress(connectionId) : "";
  if (localAddress) return localAddress;
  if (ctx.mailCache) {
    const cached = (await ctx.mailCache.listMailboxes(ownerKey, registry)).find(
      (item) => item.id === mailboxId,
    );
    if (cached?.address) return cached.address;
  }
  const provider = registry.findProviderForMailbox(mailboxId);
  if (!provider) return "";
  const mailbox = (await provider.listMailboxes()).find((item) => item.id === mailboxId);
  return mailbox?.address ?? "";
}

function result(data: unknown): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: unknown;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

async function callMailboxConfigTool(
  ctx: AppContext,
  name: string,
  args: Record<string, unknown>,
  identity: { actor: string; userId: string },
): Promise<unknown> {
  switch (name) {
    case "list_mailbox_connections": {
      const listed = listUserMailboxConnections(identity.userId);
      if (!listed.ok) throw new ToolError(listed.error, listed.message, listed.details);
      return result(listed.value);
    }
    case "connect_imap_mailbox": {
      const connected = await connectImapMailbox(identity.userId, args);
      if (!connected.ok) {
        auditRecord(ctx, identity.actor, "mailbox_connect_failed", name, {
          provider: "imap",
          reason: connected.error,
          outcome: "failed",
        });
        throw new ToolError(connected.error, connected.message, connected.details);
      }
      auditRecord(ctx, identity.actor, "mailbox_connected", name, {
        mailboxId: connected.value.mailboxId,
        connectionId: connected.value.mailboxId,
        provider: "imap",
        status: connected.value.status,
        outcome: connected.value.status === "connected" ? "ok" : "error",
      });
      void ctx.mailWatcher?.syncWatchers();
      return result(connected.value);
    }
    case "update_imap_mailbox": {
      const connectionId = typeof args.connectionId === "string" ? args.connectionId.trim() : "";
      const updated = await updateImapMailbox(identity.userId, connectionId, args);
      if (!updated.ok) {
        auditRecord(ctx, identity.actor, "mailbox_update_failed", name, {
          ...(connectionId ? { mailboxId: connectionId, connectionId } : {}),
          provider: "imap",
          reason: updated.error,
          outcome: "failed",
        });
        throw new ToolError(updated.error, updated.message, updated.details);
      }
      auditRecord(ctx, identity.actor, "mailbox_updated", name, {
        mailboxId: updated.value.mailboxId,
        connectionId: updated.value.mailboxId,
        provider: "imap",
        status: updated.value.status,
        outcome: updated.value.status === "connected" ? "ok" : "error",
      });
      void ctx.mailWatcher?.syncWatchers();
      return result(updated.value);
    }
    case "start_oauth_connect": {
      const rawProvider = args.provider;
      const safeProvider =
        rawProvider === "google" || rawProvider === "microsoft" || rawProvider === "outlook"
          ? rawProvider
          : undefined;
      const started = startOAuthConnect(identity.userId, rawProvider as OAuthProviderName);
      if (!started.ok) {
        auditRecord(ctx, identity.actor, "oauth_connect_failed", name, {
          ...(safeProvider ? { provider: safeProvider } : {}),
          reason: started.error,
          outcome: "failed",
        });
        throw new ToolError(started.error, started.message, started.details);
      }
      auditRecord(ctx, identity.actor, "oauth_connect_started", name, {
        provider: started.value.provider,
        outcome: "ok",
      });
      return result(started.value);
    }
    case "set_mailbox_enabled": {
      const connectionId = typeof args.connectionId === "string" ? args.connectionId.trim() : "";
      const toggled = setMailboxConnectionEnabled(identity.userId, connectionId, args.enabled);
      if (!toggled.ok) {
        auditRecord(ctx, identity.actor, "mailbox_state_failed", name, {
          ...(connectionId ? { mailboxId: connectionId, connectionId } : {}),
          reason: toggled.error,
          outcome: "failed",
        });
        throw new ToolError(toggled.error, toggled.message, toggled.details);
      }
      auditRecord(ctx, identity.actor, "mailbox_state_changed", name, {
        mailboxId: connectionId,
        connectionId,
        status: toggled.value.status,
        enabled: toggled.value.enabled,
        outcome: "ok",
      });
      void ctx.mailWatcher?.syncWatchers();
      return result({ ...toggled.value, connectionId });
    }
    case "delete_mailbox_connection": {
      const connectionId = typeof args.connectionId === "string" ? args.connectionId.trim() : "";
      if (args.confirmed !== true) {
        auditRecord(ctx, identity.actor, "mailbox_delete_rejected", name, {
          ...(connectionId ? { mailboxId: connectionId, connectionId } : {}),
          reason: "confirmation_required",
          outcome: "failed",
        });
        throw new ToolError("confirmation_required", "删除邮箱连接需要显式传入 confirmed: true");
      }
      const deleted = deleteMailboxConnection(identity.userId, connectionId);
      if (!deleted.ok) {
        auditRecord(ctx, identity.actor, "mailbox_delete_failed", name, {
          ...(connectionId ? { mailboxId: connectionId, connectionId } : {}),
          reason: deleted.error,
          outcome: "failed",
        });
        throw new ToolError(deleted.error, deleted.message, deleted.details);
      }
      auditRecord(ctx, identity.actor, "mailbox_deleted", name, {
        mailboxId: connectionId,
        connectionId,
        outcome: "ok",
      });
      void ctx.mailWatcher?.syncWatchers();
      return result(deleted.value);
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

async function callTool(
  ctx: AppContext,
  name: string,
  args: Record<string, unknown>,
  identity: { actor: string; scopes: Set<Scope>; userId?: string; boundMailboxIds?: string[] },
  registry: ProviderRegistry,
): Promise<unknown> {
  if (MAILBOX_CONFIG_TOOLS.has(name)) {
    if (!canManageMailboxes(identity)) {
      throw new ToolError("forbidden", "仅个人访问令牌支持配置邮箱连接");
    }
    auditRecord(ctx, identity.actor, "tool_call", name, {
      messageId: args.messageId,
    });
    return callMailboxConfigTool(ctx, name, args, identity);
  }
  const required: Scope = TOOL_SCOPES[name] ?? "read";
  if (!identity.scopes.has(required))
    throw new Error(`missing scope: ${required}`);
  auditRecord(ctx, identity.actor, "tool_call", name, {
    messageId: args.messageId,
  });
  switch (name) {
    case "list_mailboxes":
      return result({
        mailboxes: ctx.mailCache
          ? await ctx.mailCache.listMailboxes(identity.userId ?? "system", registry)
          : await registry.listMailboxes(),
      });
    case "search": {
      const searchQuery = String(args.query ?? "");
      const targetMailbox = typeof args.mailboxId === "string" ? args.mailboxId : undefined;
      const includeBody = args.includeBody === true;
      const cached = ctx.mailCache
        ? await ctx.mailCache.search(identity.userId ?? "system", registry, {
            query: searchQuery,
            mailboxId: targetMailbox,
            includeBody,
          })
        : null;
      return result({
        messages: cached
          ? cached.messages
          : await registry.search(searchQuery, targetMailbox, { includeBody }),
        matchScope: includeBody ? "主题、发件人、正文" : "主题、发件人",
        ...(cached ? { syncStatus: cached.syncStatus } : {}),
      });
    }
    case "read": {
      const msgId = String(args.messageId);
      const targetBox = typeof args.mailboxId === "string" ? args.mailboxId : undefined;
      const message = ctx.mailCache
        ? await ctx.mailCache.read(identity.userId ?? "system", registry, msgId, targetBox)
        : await registry.read(msgId, targetBox);
      if (!message) throw new Error("message not found");
      auditRecord(ctx, identity.actor, "message_read", name, {
        messageId: message.id,
        mailboxId: message.mailboxId,
      });
      return result({ message: presentMessage(message, false) });
    }
    case "download_attachment":
      return result(await downloadAttachment(ctx, identity, args, registry));
    case "list_thread": {
      const msgId = String(args.messageId ?? "");
      const targetBox = typeof args.mailboxId === "string" ? args.mailboxId : undefined;
      const messages = ctx.mailCache
        ? await ctx.mailCache.listThread(identity.userId ?? "system", registry, msgId, targetBox)
        : await registry.listThread(msgId, targetBox);
      return result({
        messages: messages.map((message) => presentMessage({ ...message, to: [], text: "" }, false)),
      });
    }
    case "get_draft": {
      if (!ctx.store) throw new DraftStoreUnavailableError();
      const draft = ctx.store.getDraft(
        identity.actor,
        String(args.draftId ?? ""),
        ctx.now(),
      );
      if (!draft || !mailboxIsBound(identity, draft.mailboxId)) throw new ToolError("not_found", "draft not found");
      return result({
        draft: draftPayload(
          draft,
          await mailboxAddress(ctx, identity.userId ?? "system", registry, draft.mailboxId),
        ),
      });
    }
    case "prepare_draft":
      return result(await prepareDraft(ctx, identity, args, registry, "mcp"));
    case "organize":
      return result(await organizeMessage(ctx, identity, args, registry));
    case "claim_messages":
      return result(await claimInbox(ctx, identity, args, registry));
    case "complete_claim":
      return result(await completeInboxClaim(ctx, identity, args));
    case "prepare_calendar_reply":
      return result(await prepareCalendarReply(ctx, identity, args, registry, "mcp"));
    case "send": {
      if (args.confirmed !== true) throw new Error("confirmation required");
      if (!ctx.store) throw new DraftStoreUnavailableError();
      const draftId = String(args.draftId ?? "");
      const draft = ctx.store.getDraft(identity.actor, draftId, ctx.now());
      if (!draft || !mailboxIsBound(identity, draft.mailboxId)) {
        auditRecord(ctx, identity.actor, "send_rejected", "send", {
          draftId,
          reason: "not_found",
          outcome: "failed",
        });
        throw new Error("draft not found");
      }
      if (!canConfirm(identity, draft)) {
        auditRecord(ctx, identity.actor, "send_rejected", "send", {
          draftId,
          mailboxId: draft.mailboxId,
          reason: "mailbox_forbidden",
          outcome: "failed",
        });
        throw new ToolError("mailbox_forbidden", "你没有确认这只邮箱的权限");
      }
      const outcome = await executeSend(ctx, identity.actor, draft, registry, {
        forceDryRun: args.dryRun === true,
      });
      if (!outcome.ok)
        throw new ToolError(outcome.code, outcome.message);
      return result(outcome.value);
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

async function body(req: IncomingMessage): Promise<JsonBody> {
  const pathname = (req.url ?? "").split("?")[0];
  const maxBytes =
    pathname === "/api/mail/drafts" || pathname === "/mcp"
      ? DRAFT_MAX_JSON_BYTES
      : DEFAULT_MAX_JSON_BYTES;
  return (await readJsonBody(req, maxBytes)) as JsonBody;
}

function restErrorResponse(error: unknown): {
  status: number;
  body: Record<string, unknown>;
} {
  if (error instanceof ToolError)
    return {
      status: toolErrorStatus(error.code),
      body: {
        ok: false,
        error: error.code,
        message: error.message,
        ...(error.details ?? {}),
      },
    };
  if (error instanceof DraftStoreUnavailableError)
    return {
      status: 503,
      body: {
        ok: false,
        error: "durable_store_unavailable",
        message: "草稿库暂不可用，请检查 NX_INBOX_AUTH_PATH 与凭据密钥配置",
      },
    };
  if (error instanceof DraftValidationError)
    return {
      status: 400,
      body: { ok: false, error: "invalid_attachment", message: error.message },
    };
  if (error instanceof AttachmentTooLargeError)
    return {
      status: 413,
      body: { ok: false, error: error.code, message: error.message },
    };
  if (error instanceof IdempotencyConflictError)
    return {
      status: 409,
      body: {
        ok: false,
        error: "idempotency_conflict",
        message: "同一幂等键已用于内容不同的草稿",
      },
    };
  const message = error instanceof Error ? error.message : "internal error";
  return {
    status: message.includes("not found") ? 404 : 400,
    body: { ok: false, error: message },
  };
}

function respondToRestError(res: ServerResponse, error: unknown): void {
  if (error instanceof PayloadTooLargeError) {
    json(res, 413, { ok: false, error: error.code, message: error.message });
    return;
  }
  if (error instanceof URIError || error instanceof SyntaxError) {
    json(res, 400, { ok: false, error: "invalid_request" });
    return;
  }
  if (
    error instanceof ToolError ||
    error instanceof DraftStoreUnavailableError ||
    error instanceof DraftValidationError ||
    error instanceof AttachmentTooLargeError ||
    error instanceof IdempotencyConflictError
  ) {
    const { status, body: responseBody } = restErrorResponse(error);
    json(res, status, responseBody);
    return;
  }
  if (
    error instanceof Error &&
    (error.message === "message not found" ||
      error.message.startsWith("unknown mailbox") ||
      error.message === GMAIL_CONNECTION_FAILED ||
      error.message === GRAPH_CONNECTION_FAILED ||
      error.message === "request body must be an object" ||
      error.message === "IMAP is not configured" ||
      error.message === "IMAP connection or authentication failed" ||
      error.message === "该邮箱连接未保存 SMTP 主机，无法真实发送")
  ) {
    const { status, body: responseBody } = restErrorResponse(error);
    json(res, status, responseBody);
    return;
  }
  console.error("REST request failed", error);
  json(res, 500, { ok: false, error: "internal_error" });
}

async function rest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppContext,
): Promise<boolean> {
  try {
    return await restInner(req, res, ctx);
  } catch (error) {
    respondToRestError(res, error);
    return true;
  }
}

async function restInner(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppContext,
): Promise<boolean> {
  if (!req.url) return false;
  const requestPath = req.url.split("?")[0];
  if (
    !req.url.startsWith("/api/mail/") &&
    !req.url.startsWith("/api/mobile/") &&
    !req.url.startsWith("/api/audit") &&
    requestPath !== "/api/account/send-policy" &&
    requestPath !== "/api/account/webhooks" &&
    !requestPath.startsWith("/api/account/webhooks/")
  )
    return false;
  if (isCrossSiteMutation(req)) {
    json(res, 403, { ok: false, error: "csrf_blocked", message: "拒绝跨站修改请求" });
    return true;
  }
  const hasBearerHeader = /^bearer\s+/i.test((req.headers.authorization ?? "").trim());
  const sessionIdentity = accountIdentity(req);
  const hasSessionCredential = Boolean(req.headers.cookie || req.headers["x-nx-session"]);
  const identity =
    sessionIdentity ??
    (hasSessionCredential ? null : auth(req) ?? accountBearerIdentity(req));
  const requestProviders = accountProviders(
    req,
    ctx.providers,
    identity?.userId,
    identity?.boundMailboxIds,
  );
  const parsed = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET" && parsed.pathname === "/api/mail/mailboxes") {
      if (scopeError(res, identity, "read")) return true;
      const forceRefresh = ["1", "true", "yes"].includes(
        (parsed.searchParams.get("refresh") ?? "").toLowerCase(),
      );
      const value = ctx.mailCache
        ? await ctx.mailCache.listMailboxes(identity?.userId ?? "system", requestProviders, { forceRefresh })
        : await requestProviders.listMailboxes();
      json(res, 200, {
        mailboxes: value.map((box) => {
          const sig = signatureForConnection(box.connectionId ?? connectionIdForMailbox(box.id));
          return sig.text ? { ...box, signature: sig.text, signatureEnabled: sig.enabled } : box;
        }),
      });
      return true;
    }
    if (req.method === "GET" && parsed.pathname === "/api/mail/search") {
      if (scopeError(res, identity, "read")) return true;
      const query = parsed.searchParams.get("query") ?? "";
      const mailboxId = parsed.searchParams.get("mailboxId") ?? undefined;
      const sender = (parsed.searchParams.get("sender") ?? "").toLowerCase();
      const since = parsed.searchParams.get("since");
      const before = parsed.searchParams.get("before");
      const includeBody = ["1", "true", "yes"].includes(
        (parsed.searchParams.get("includeBody") ?? "").toLowerCase(),
      );
      const refresh = ["1", "true", "yes"].includes(
        (parsed.searchParams.get("refresh") ?? "").toLowerCase(),
      );
      const sinceDate = since && !Number.isNaN(Date.parse(since)) ? new Date(since) : undefined;
      const beforeDate = before && !Number.isNaN(Date.parse(before)) ? new Date(before) : undefined;
      const searchOptions = {
        ...(sinceDate ? { since: sinceDate } : {}),
        ...(beforeDate ? { before: beforeDate } : {}),
        includeBody,
      };
      const cachedResult = ctx.mailCache
        ? await ctx.mailCache.search(identity?.userId ?? "system", requestProviders, {
            query,
            mailboxId,
            sender: sender || undefined,
            since: sinceDate,
            before: beforeDate,
            includeBody,
            refresh,
          })
        : null;
      const searchResult = cachedResult
        ? cachedResult
        : mailboxId
          ? {
              messages: await requestProviders.search(query, mailboxId, searchOptions),
              mailboxErrors: [],
            }
          : await requestProviders.searchAcross(query, searchOptions);
      const filtered = cachedResult
        ? searchResult.messages
        : searchResult.messages.filter((message) => {
            const at = Date.parse(message.receivedAt);
            return (
              (!sender || message.from.toLowerCase().includes(sender)) &&
              (!since || at >= Date.parse(since)) &&
              (!before || at < Date.parse(before))
            );
          });
      const offset = Math.max(
        0,
        Number(parsed.searchParams.get("cursor") ?? 0) || 0,
      );
      const limit = Math.min(
        100,
        Math.max(1, Number(parsed.searchParams.get("limit") ?? 25) || 25),
      );
      const messages = filtered.slice(offset, offset + limit);
      json(res, 200, {
        messages,
        nextCursor:
          offset + messages.length < filtered.length
            ? String(offset + messages.length)
            : null,
        matchScope:
          query || sender
            ? includeBody
              ? "主题、发件人、正文"
              : "主题、发件人"
            : "最近邮件",
        mailboxErrors: searchResult.mailboxErrors,
        ...(cachedResult ? { syncStatus: cachedResult.syncStatus } : {}),
      });
      return true;
    }
    const attachmentMatch = parsed.pathname.match(
      /^\/api\/mail\/messages\/([^/]+)\/attachments\/(\d+)$/,
    );
    if (req.method === "GET" && attachmentMatch) {
      if (scopeError(res, identity, "read")) return true;
      try {
        const file = await downloadAttachment(ctx, identity!, {
          messageId: decodeURIComponent(attachmentMatch[1]),
          mailboxId: parsed.searchParams.get("mailboxId") ?? "",
          index: Number(attachmentMatch[2]),
        }, requestProviders);
        const filename = file.name.replace(/[\r\n"]/g, "_").slice(0, 180) || "attachment";
        res.writeHead(200, {
          "content-type": file.contentType || "application/octet-stream",
          "content-length": String(file.size),
          "content-disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(Buffer.from(file.contentBase64, "base64"));
      } catch (error) {
        const { status, body: responseBody } = restErrorResponse(error);
        json(res, status, responseBody);
      }
      return true;
    }
    const threadMatch = parsed.pathname.match(/^\/api\/mail\/messages\/([^/]+)\/thread$/);
    if (req.method === "GET" && threadMatch) {
      if (scopeError(res, identity, "read")) return true;
      const msgId = decodeURIComponent(threadMatch[1]);
      const targetBox = parsed.searchParams.get("mailboxId") ?? undefined;
      const messages = ctx.mailCache
        ? await ctx.mailCache.listThread(identity?.userId ?? "system", requestProviders, msgId, targetBox)
        : await requestProviders.listThread(msgId, targetBox);
      json(res, 200, {
        messages: messages.map((message) => ({
          id: message.id,
          mailboxId: message.mailboxId,
          subject: message.subject,
          from: message.from,
          receivedAt: message.receivedAt,
          unread: message.unread,
          conversationId: message.conversationId,
        })),
      });
      return true;
    }
    const messageMatch = parsed.pathname.match(
      /^\/api\/mail\/messages\/([^/]+)$/,
    );
    if (req.method === "GET" && messageMatch) {
      if (scopeError(res, identity, "read")) return true;
      const msgId = decodeURIComponent(messageMatch[1]);
      const targetBox = parsed.searchParams.get("mailboxId") ?? undefined;
      const message = ctx.mailCache
        ? await ctx.mailCache.read(identity?.userId ?? "system", requestProviders, msgId, targetBox)
        : await requestProviders.read(msgId, targetBox);
      if (!message) {
        json(res, 404, {
          ok: false,
          error: "not_found",
          message: "邮件不存在",
        });
        return true;
      }
      auditRecord(ctx, identity!.actor, "message_read", "read", {
        messageId: message.id,
        mailboxId: message.mailboxId,
      });
      json(res, 200, { message: presentMessage(message, true) });
      return true;
    }
    const organizeMatch = parsed.pathname.match(
      /^\/api\/mail\/messages\/([^/]+)\/organize$/,
    );
    if (req.method === "POST" && organizeMatch) {
      if (scopeError(res, identity, "organize")) return true;
      const input = await body(req);
      const outcome = await organizeMessage(ctx, identity!, {
        messageId: decodeURIComponent(organizeMatch[1]),
        mailboxId: String(input.mailboxId ?? ""),
        action: input.action,
        destinationMailboxId: input.destinationMailboxId,
      }, requestProviders);
      json(res, 200, outcome);
      return true;
    }
    if (req.method === "GET" && parsed.pathname === "/api/mail/drafts") {
      if (scopeError(res, identity, "draft")) return true;
      if (!ctx.store) throw new DraftStoreUnavailableError();
      const status = parsed.searchParams.get("status") ?? "";
      if (status && !DRAFT_LIST_STATUSES.has(status as DraftStatus)) {
        json(res, 400, {
          ok: false,
          error: "invalid_status",
          message: "状态筛选无效",
        });
        return true;
      }
      const mailboxId = (parsed.searchParams.get("mailboxId") ?? "").trim();
      const drafts = ctx.store.listDrafts(identity!.actor, ctx.now(), {
        ...(status ? { status: status as DraftStatus } : {}),
        ...(mailboxId ? { mailboxId } : {}),
      });
      const visible = drafts.filter((draft) => mailboxIsBound(identity!, draft.mailboxId));
      const addresses = await resolveMailboxAddresses(
        ctx,
        identity?.userId ?? "system",
        requestProviders,
        visible.map((draft) => draft.mailboxId),
      );
      json(res, 200, {
        drafts: visible.map((draft) =>
          draftListPayload(draft, addresses.get(draft.mailboxId) ?? ""),
        ),
      });
      return true;
    }
    if (req.method === "GET" && parsed.pathname === "/api/audit") {
      if (scopeError(res, identity, "read")) return true;
      if (identity?.userId && !isAdmin(identity.userId)) {
        json(res, 403, {
          ok: false,
          error: "admin_required",
          message: "仅超级管理员可查看审计日志",
        });
        return true;
      }
      if (!ctx.auditLog) {
        json(res, 503, {
          ok: false,
          error: "audit_unavailable",
          message: "审计库暂不可用",
        });
        return true;
      }
      const action = parsed.searchParams.get("action") ?? "";
      if (action && !AUDIT_QUERY_ACTIONS.has(action)) {
        json(res, 400, {
          ok: false,
          error: "invalid_action",
          message: "动作筛选无效",
        });
        return true;
      }
      const since = parseInstant(parsed.searchParams.get("since"));
      const before = parseInstant(parsed.searchParams.get("before"));
      if (since === "invalid" || before === "invalid") {
        json(res, 400, {
          ok: false,
          error: "invalid_time",
          message: "时间筛选无效",
        });
        return true;
      }
      const operator = (parsed.searchParams.get("operator") ?? "").trim();
      const isTeamAdmin = Boolean(identity?.userId && isAdmin(identity.userId));
      if (!isTeamAdmin && operator && operator !== identity!.actor) {
        json(res, 200, { records: [] });
        return true;
      }
      const resolvedActor = isTeamAdmin
        ? operator
          ? (findUserIdByEmail(operator) ?? operator)
          : undefined
        : identity!.actor;
      const rawRecords = ctx.auditLog.list({
        ...(resolvedActor ? { actor: resolvedActor } : {}),
        ...(action ? { action } : {}),
        ...(since ? { since } : {}),
        ...(before ? { before } : {}),
        limit: identity!.boundMailboxIds ? 500 : 100,
      });
      const records = identity!.boundMailboxIds
        ? rawRecords
            .filter((record) => record.mailboxId !== null && mailboxIsBound(identity!, record.mailboxId))
            .slice(0, 100)
        : rawRecords;
      json(res, 200, { records });
      return true;
    }
    if (req.method === "POST" && parsed.pathname === "/api/mail/drafts") {
      if (scopeError(res, identity, "draft")) return true;
      const input = await body(req);
      const idempotencyKey = req.headers["idempotency-key"];
      if (typeof idempotencyKey === "string")
        input.idempotency_key = idempotencyKey;
      const prepared = await prepareDraft(ctx, identity!, input, requestProviders, "web");
      json(res, 201, prepared);
      return true;
    }
    if (req.method === "GET" && parsed.pathname === "/api/mail/approvals") {
      if (hasBearerHeader) {
        json(res, 403, { ok: false, error: "session_required" });
        return true;
      }
      if (!sessionIdentity?.userId) {
        json(res, 401, { ok: false, error: "unauthorized", message: "请先登录" });
        return true;
      }
      if (scopeError(res, sessionIdentity, "draft")) return true;
      if (!ctx.store) throw new DraftStoreUnavailableError();
      const bucket = parsed.searchParams.get("bucket") ?? "pending";
      if (bucket !== "pending" && bucket !== "mine" && bucket !== "rejected") {
        json(res, 400, { ok: false, error: "invalid_bucket", message: "审批筛选无效" });
        return true;
      }
      const confirmIds = connectionIdsAtLevel(sessionIdentity.userId, "confirm");
      const drafts =
        bucket === "mine"
          ? ctx.store.listDrafts(sessionIdentity.actor, ctx.now())
          : bucket === "pending"
            ? ctx.store.listDraftsForMailboxKeys(confirmIds, ctx.now(), {
                status: "prepared",
                excludeOwner: sessionIdentity.actor,
              })
            : [
                ...ctx.store.listDrafts(sessionIdentity.actor, ctx.now(), { status: "rejected" }),
                ...ctx.store.listDraftsForMailboxKeys(confirmIds, ctx.now(), {
                  status: "rejected",
                  excludeOwner: sessionIdentity.actor,
                }),
              ];
      const seen = new Set<string>();
      const unique = drafts.filter((draft) => (seen.has(draft.id) ? false : seen.add(draft.id)));
      json(res, 200, {
        bucket,
        drafts: await approvalItems(ctx, sessionIdentity.userId, unique, requestProviders),
      });
      return true;
    }
    if (req.method === "GET" && parsed.pathname === "/api/mobile/send-summary") {
      if (hasBearerHeader) {
        json(res, 403, { ok: false, error: "session_required", message: "仅允许登录会话访问" });
        return true;
      }
      if (!sessionIdentity?.userId) {
        json(res, 401, { ok: false, error: "unauthorized", message: "请先登录" });
        return true;
      }
      const policy = readSendPolicy(sessionIdentity.userId);
      const dryRun = policy.dryRunOverride === null ? effectiveDryRun() : policy.dryRunOverride;
      const hourlyLimit = parseHourlyLimit(process.env.NX_INBOX_SEND_HOURLY_LIMIT);
      const since = new Date(ctx.now().getTime() - 60 * 60 * 1000);
      const hourlyUsed = ctx.store?.submissionsSince(sessionIdentity.userId, since) ?? 0;
      const hourlyRemaining = Math.max(0, hourlyLimit - hourlyUsed);
      json(res, 200, { dryRun, hourlyLimit, hourlyUsed, hourlyRemaining });
      return true;
    }
    if (
      parsed.pathname === "/api/mobile/push/subscription" ||
      parsed.pathname === "/api/mobile/push/test" ||
      parsed.pathname === "/api/mobile/notify-preview" ||
      parsed.pathname === "/api/mobile/events"
    ) {
      if (hasBearerHeader) {
        json(res, 403, { ok: false, error: "session_required", message: "仅允许登录会话访问" });
        return true;
      }
      const sessionCtx = currentSessionContext(req);
      if (!sessionIdentity?.userId || !sessionCtx) {
        json(res, 401, { ok: false, error: "unauthorized", message: "请先登录" });
        return true;
      }
      if (req.method === "GET" && parsed.pathname === "/api/mobile/events") {
        if (!ctx.mobileEventHub) {
          json(res, 503, { ok: false, error: "events_unavailable", message: "实时事件流暂不可用" });
          return true;
        }
        ctx.mobileEventHub.attach(sessionIdentity.userId, req, res, {
          sessionTokenHash: sessionCtx.tokenHash,
        });
        return true;
      }
      if (req.method === "GET" && parsed.pathname === "/api/mobile/notify-preview") {
        const event = (parsed.searchParams.get("event") ?? "").trim();
        const id = (parsed.searchParams.get("id") ?? "").trim();
        const includeSubject = ["1", "true", "yes"].includes(
          (parsed.searchParams.get("includeSubject") ?? "").toLowerCase(),
        );
        if (!id || !isMobilePushEventName(event)) {
          json(res, 400, { ok: false, error: "invalid_request", message: "需要有效的 event 和 id" });
          return true;
        }
        if (event === "mail.received") {
          const mailboxIdParam = (parsed.searchParams.get("mailboxId") ?? "").trim();
          const connId = connectionIdForMailbox(mailboxIdParam || id);
          if (connId && !levelAllows(mailboxLevelFor(sessionIdentity.userId, connId), "read")) {
            json(res, 404, { ok: false, error: "not_found", message: "邮件不存在" });
            return true;
          }
          let summary =
            ctx.mailCache?.getCachedMessageSummary(
              sessionIdentity.userId,
              id,
              mailboxIdParam || undefined,
            ) ?? null;
          if (!summary && connId) {
            const ownerId = connectionOwner(connId);
            if (ownerId && ownerId !== sessionIdentity.userId) {
              summary =
                ctx.mailCache?.getCachedMessageSummary(
                  ownerId,
                  id,
                  mailboxIdParam || undefined,
                ) ?? null;
            }
          }
          if (!summary) {
            const provider = mailboxIdParam
              ? requestProviders.findProviderForMailbox(mailboxIdParam)
              : connId
                ? requestProviders
                    .listProviders()
                    .find((candidate) => candidate.cacheConnectionId?.() === connId)
                : requestProviders.findProviderForMailbox(id);
            if (provider) {
              try {
                const summaries = await provider.search("", mailboxIdParam || undefined, {
                  limit: 30,
                  includeBody: false,
                });
                summary = summaries.find((item) => item.id === id) ?? null;
              } catch {
                summary = null;
              }
            }
          }
          if (summary) {
            const summaryConn = connectionIdForMailbox(summary.mailboxId);
            if (summaryConn && !levelAllows(mailboxLevelFor(sessionIdentity.userId, summaryConn), "read")) {
              json(res, 404, { ok: false, error: "not_found", message: "邮件不存在" });
              return true;
            }
          }
          json(res, 200, {
            event,
            resourceId: id,
            title: summary?.from ? `来自 ${summary.from} 的新邮件` : "收到新邮件",
            subtitle: summary?.receivedAt ? `接收于 ${summary.receivedAt}` : "打开应用查看详情",
            ...(includeSubject && summary?.subject
              ? { subjectPreview: truncatePreviewText(summary.subject, 60) }
              : {}),
            expiresAt: null,
          });
          return true;
        }
        if (!ctx.store) throw new DraftStoreUnavailableError();
        const viewed = viewDraft(ctx.store, sessionIdentity, id, ctx.now());
        if (!viewed.draft) {
          json(res, viewed.status, {
            ok: false,
            error: viewed.status === 403 ? "mailbox_forbidden" : "not_found",
            message: viewed.status === 403 ? "你没有确认这只邮箱的权限" : "草稿不存在或已过期",
          });
          return true;
        }
        const title =
          event === "draft.prepared"
            ? "AI 已起草邮件"
            : event === "approval.requested"
              ? "有邮件待你确认发送"
              : "待确认草稿即将过期";
        const recipientLabel =
          viewed.draft.to.length > 1
            ? `发往 ${viewed.draft.to[0]} 等 ${viewed.draft.to.length} 人`
            : `发往 ${viewed.draft.to[0] ?? ""}`;
        json(res, 200, {
          event,
          resourceId: viewed.draft.id,
          title,
          subtitle: recipientLabel,
          ...(includeSubject && viewed.draft.subject
            ? { subjectPreview: truncatePreviewText(viewed.draft.subject, 60) }
            : {}),
          expiresAt: viewed.draft.expiresAt,
        });
        return true;
      }
      if (!ctx.mobilePushStore || !ctx.mobilePushDispatcher) {
        json(res, 503, {
          ok: false,
          error: "push_store_unavailable",
          message: "推送存储暂不可用，请检查 NX_INBOX_AUTH_PATH 与 32 字节加密密钥",
        });
        return true;
      }
      if (req.method === "PUT" && parsed.pathname === "/api/mobile/push/subscription") {
        const input = await body(req);
        if (!isMobilePushTransport(input.transport)) {
          json(res, 400, {
            ok: false,
            error: "invalid_transport",
            message: "transport 必须是 apns_relay、fcm_relay 或 unifiedpush",
          });
          return true;
        }
        const transport = input.transport;
        const rawTarget =
          typeof input.endpointOrToken === "string"
            ? input.endpointOrToken
            : transport === "unifiedpush" && typeof input.endpoint === "string"
              ? input.endpoint
              : transport !== "unifiedpush" && typeof input.token === "string"
                ? input.token
                : "";
        const target = rawTarget.trim();
        if (!target || target.length > 4096 || /[\r\n\0]/.test(target)) {
          json(res, 400, {
            ok: false,
            error: "invalid_target",
            message: "缺少有效的推送地址或设备令牌",
          });
          return true;
        }
        if (transport === "unifiedpush") {
          try {
            await assertSafeWebhookUrl(target, { lookup: ctx.mobilePushDeliverOptions?.lookup });
          } catch (error) {
            const err =
              error instanceof WebhookUrlError
                ? error
                : new WebhookUrlError("invalid_url", "UnifiedPush 地址无效");
            json(res, 400, { ok: false, error: err.code, message: err.message });
            return true;
          }
        } else if (/\s/.test(target)) {
          json(res, 400, {
            ok: false,
            error: "invalid_target",
            message: "推送令牌不能包含空白字符",
          });
          return true;
        }
        let events: MobilePushEventName[];
        if (input.events === undefined) {
          events = [...MOBILE_PUSH_EVENTS];
        } else {
          if (!Array.isArray(input.events) || input.events.length === 0) {
            json(res, 400, {
              ok: false,
              error: "invalid_events",
              message: "请至少选择一个有效的推送事件",
            });
            return true;
          }
          const parsedEvents: MobilePushEventName[] = [];
          for (const item of input.events) {
            if (!isMobilePushEventName(item)) {
              json(res, 400, {
                ok: false,
                error: "invalid_events",
                message: "推送事件名称无效",
              });
              return true;
            }
            if (!parsedEvents.includes(item)) parsedEvents.push(item);
          }
          events = parsedEvents;
        }
        const quietHours = parseQuietHours(input.quietHours);
        if (!quietHours.ok) {
          json(res, 400, {
            ok: false,
            error: "invalid_quiet_hours",
            message: quietHours.message,
          });
          return true;
        }
        const saved = ctx.mobilePushStore.upsert({
          userId: sessionCtx.user.id,
          sessionTokenHash: sessionCtx.tokenHash,
          transport,
          endpointOrToken: target,
          events,
          quietHours: quietHours.value,
          now: ctx.now(),
        });
        ctx.mailWatcher?.syncWatchers();
        json(res, 200, { ok: true, subscription: presentMobilePushSubscription(saved) });
        return true;
      }
      if (req.method === "DELETE" && parsed.pathname === "/api/mobile/push/subscription") {
        const deleted = ctx.mobilePushStore.deleteBySessionHash(sessionCtx.tokenHash);
        if (deleted) ctx.mailWatcher?.syncWatchers();
        json(res, 200, { ok: true, deleted });
        return true;
      }
      if (req.method === "POST" && parsed.pathname === "/api/mobile/push/test") {
        const sub = ctx.mobilePushStore.getBySessionHash(sessionCtx.tokenHash);
        if (!sub) {
          json(res, 404, {
            ok: false,
            error: "not_found",
            message: "当前会话尚未注册推送订阅",
          });
          return true;
        }
        const result = await ctx.mobilePushDispatcher.sendTestPush(sub);
        if (result.deleted) ctx.mailWatcher?.syncWatchers();
        json(res, 200, result);
        return true;
      }
    }
    if (
      (req.method === "GET" || req.method === "POST") &&
      parsed.pathname === "/api/account/send-policy"
    ) {
      if (hasBearerHeader) {
        json(res, 403, { ok: false, error: "session_required", message: "发送策略仅允许登录会话访问" });
        return true;
      }
      if (!sessionIdentity?.userId) {
        json(res, 401, { ok: false, error: "unauthorized", message: "请先登录" });
        return true;
      }
      if (!isAdmin(sessionIdentity.userId)) {
        json(res, 403, { ok: false, error: "admin_required", message: "仅超级管理员可查看或修改发送策略" });
        return true;
      }
      if (req.method === "POST") {
        const saved = saveSendPolicy(sessionIdentity.userId, await body(req));
        if (!saved.ok) {
          json(res, saved.status, { ok: false, error: saved.error, message: saved.message });
          return true;
        }
      }
      const policy = readSendPolicy(sessionIdentity.userId);
      const since = new Date(ctx.now().getTime() - 60 * 60 * 1000);
      const hourlyUsed = ctx.store?.submissionsSince(sessionIdentity.userId, since) ?? 0;
      json(res, 200, {
        dryRun: policy.dryRunOverride === null ? effectiveDryRun() : policy.dryRunOverride,
        dryRunOverridden: policy.dryRunOverride !== null,
        hourlyLimit: parseHourlyLimit(process.env.NX_INBOX_SEND_HOURLY_LIMIT),
        hourlyUsed,
        canEdit: policy.canEdit,
        instanceAllowlist: policy.instanceAllowlist,
        connections: policy.connections.map((connection) => ({
          ...connection,
          hourlyUsed: ctx.store?.submissionsSinceMailbox(connection.mailboxId, since) ?? 0,
        })),
      });
      return true;
    }
    if (
      parsed.pathname === "/api/account/webhooks" ||
      parsed.pathname.startsWith("/api/account/webhooks/")
    ) {
      if (hasBearerHeader) {
        json(res, 403, { ok: false, error: "session_required", message: "Webhook 管理仅允许登录会话访问" });
        return true;
      }
      if (!sessionIdentity?.userId) {
        json(res, 401, { ok: false, error: "unauthorized", message: "请先登录" });
        return true;
      }
      if (!ctx.webhookStore) {
        json(res, 503, { ok: false, error: "webhook_store_unavailable", message: "Webhook 存储暂不可用，请检查 NX_INBOX_AUTH_PATH 与 32 字节加密密钥" });
        return true;
      }
      const userId = sessionIdentity.userId;
      const accessibleIds = new Set(accessibleConnectionIdsForUser(userId));
      const parseWebhookMailboxIds = (raw: unknown): string[] | null => {
        if (raw === undefined || raw === null) return [];
        if (!Array.isArray(raw)) return null;
        const ids: string[] = [];
        for (const item of raw) {
          if (typeof item !== "string" || !item.trim()) return null;
          const trimmed = item.trim();
          if (!accessibleIds.has(trimmed)) return null;
          if (!ids.includes(trimmed)) ids.push(trimmed);
        }
        return ids;
      };
      const parseWebhookEvents = (raw: unknown): WebhookEventName[] | null => {
        if (!Array.isArray(raw) || raw.length === 0) return null;
        const parsedEvents: WebhookEventName[] = [];
        for (const item of raw) {
          if (!isWebhookEventName(item)) return null;
          if (!parsedEvents.includes(item)) parsedEvents.push(item);
        }
        return parsedEvents;
      };

      if (req.method === "GET" && parsed.pathname === "/api/account/webhooks") {
        json(res, 200, {
          webhooks: ctx.webhookStore.listWebhooksForUser(userId),
          deliveries: ctx.webhookStore.listDeliveriesForUser(userId, 30),
          events: WEBHOOK_EVENTS,
        });
        return true;
      }
      if (req.method === "POST" && parsed.pathname === "/api/account/webhooks") {
        const input = await body(req);
        const name = String(input.name ?? "").trim();
        const rawUrl = String(input.url ?? "").trim();
        if (!name || name.length > 64) {
          json(res, 400, { ok: false, error: "invalid_request", message: "请填写 1 到 64 字的 Webhook 名称" });
          return true;
        }
        try {
          await assertSafeWebhookUrl(rawUrl, { lookup: ctx.webhookDeliverOptions?.lookup });
        } catch (error) {
          const err = error instanceof WebhookUrlError ? error : new WebhookUrlError("invalid_url", "Webhook 地址无效");
          json(res, 400, { ok: false, error: err.code, message: err.message });
          return true;
        }
        const events = parseWebhookEvents(input.events ?? ["mail.received"]);
        if (!events) {
          json(res, 400, { ok: false, error: "invalid_events", message: "请至少选择一个有效的订阅事件" });
          return true;
        }
        const mailboxIds = parseWebhookMailboxIds(input.mailboxIds);
        if (!mailboxIds) {
          json(res, 400, { ok: false, error: "invalid_mailboxes", message: "所选邮箱连接不存在或无权限" });
          return true;
        }
        const customSecret = typeof input.secret === "string" ? input.secret.trim() : "";
        if (customSecret && (customSecret.length < 12 || customSecret.length > 128)) {
          json(res, 400, { ok: false, error: "invalid_secret", message: "自定义密钥长度需为 12 到 128 位" });
          return true;
        }
        const created = ctx.webhookStore.createWebhook({
          userId,
          name,
          url: rawUrl,
          secret: customSecret || undefined,
          events,
          mailboxIds,
          includeSubject: input.includeSubject === true,
          includeText: input.includeText === true,
          now: ctx.now(),
        });
        ctx.mailWatcher?.syncWatchers();
        json(res, 201, created);
        return true;
      }
      const rotateMatch = parsed.pathname.match(/^\/api\/account\/webhooks\/([^/]+)\/rotate-secret$/);
      if (req.method === "POST" && rotateMatch) {
        const id = decodeURIComponent(rotateMatch[1]);
        const secret = ctx.webhookStore.rotateSecret(userId, id, undefined, ctx.now());
        if (!secret) {
          json(res, 404, { ok: false, error: "not_found", message: "Webhook 不存在" });
          return true;
        }
        ctx.mailWatcher?.syncWatchers();
        json(res, 200, { ok: true, secret });
        return true;
      }
      const testMatch = parsed.pathname.match(/^\/api\/account\/webhooks\/([^/]+)\/test$/);
      if (req.method === "POST" && testMatch) {
        const id = decodeURIComponent(testMatch[1]);
        const target = ctx.webhookStore.getTargetForUser(userId, id);
        if (!target) {
          json(res, 404, { ok: false, error: "not_found", message: "Webhook 不存在" });
          return true;
        }
        const testBody = buildWebhookTestPayload(target.id, ctx.now().toISOString());
        const result = await deliverSignedWebhook(
          { url: target.url, secret: target.secret },
          "webhook.test",
          testBody,
          { ...ctx.webhookDeliverOptions, retryDelaysMs: [0], now: ctx.now },
        );
        const delivery = ctx.webhookStore.recordDelivery({
          id: result.deliveryId,
          webhookId: target.id,
          userId,
          event: "webhook.test",
          status: result.ok ? "ok" : "failed",
          httpStatus: result.httpStatus,
          attempts: result.attempts,
          durationMs: result.durationMs,
          errorCode: result.errorCode,
          now: ctx.now(),
        });
        json(res, 200, { ok: result.ok, delivery });
        return true;
      }
      const hookIdMatch = parsed.pathname.match(/^\/api\/account\/webhooks\/([^/]+)$/);
      if (hookIdMatch && (req.method === "PATCH" || req.method === "DELETE")) {
        const id = decodeURIComponent(hookIdMatch[1]);
        if (req.method === "DELETE") {
          const deleted = ctx.webhookStore.deleteWebhook(userId, id);
          if (!deleted) {
            json(res, 404, { ok: false, error: "not_found", message: "Webhook 不存在" });
            return true;
          }
          ctx.mailWatcher?.syncWatchers();
          json(res, 200, { ok: true });
          return true;
        }
        const input = await body(req);
        const patch: Parameters<WebhookStore["updateWebhook"]>[2] = { now: ctx.now() };
        if (input.name !== undefined) {
          const name = String(input.name ?? "").trim();
          if (!name || name.length > 64) {
            json(res, 400, { ok: false, error: "invalid_request", message: "请填写 1 到 64 字的 Webhook 名称" });
            return true;
          }
          patch.name = name;
        }
        if (input.url !== undefined) {
          const rawUrl = String(input.url ?? "").trim();
          try {
            await assertSafeWebhookUrl(rawUrl, { lookup: ctx.webhookDeliverOptions?.lookup });
          } catch (error) {
            const err = error instanceof WebhookUrlError ? error : new WebhookUrlError("invalid_url", "Webhook 地址无效");
            json(res, 400, { ok: false, error: err.code, message: err.message });
            return true;
          }
          patch.url = rawUrl;
        }
        if (input.events !== undefined) {
          const events = parseWebhookEvents(input.events);
          if (!events) {
            json(res, 400, { ok: false, error: "invalid_events", message: "请至少选择一个有效的订阅事件" });
            return true;
          }
          patch.events = events;
        }
        if (input.mailboxIds !== undefined) {
          const mailboxIds = parseWebhookMailboxIds(input.mailboxIds);
          if (!mailboxIds) {
            json(res, 400, { ok: false, error: "invalid_mailboxes", message: "所选邮箱连接不存在或无权限" });
            return true;
          }
          patch.mailboxIds = mailboxIds;
        }
        if (typeof input.includeSubject === "boolean") patch.includeSubject = input.includeSubject;
        if (typeof input.includeText === "boolean") patch.includeText = input.includeText;
        if (typeof input.enabled === "boolean") patch.enabled = input.enabled;
        const updated = ctx.webhookStore.updateWebhook(userId, id, patch);
        if (!updated) {
          json(res, 404, { ok: false, error: "not_found", message: "Webhook 不存在" });
          return true;
        }
        ctx.mailWatcher?.syncWatchers();
        json(res, 200, { webhook: updated });
        return true;
      }
      json(res, 404, { ok: false, error: "not_found" });
      return true;
    }
    const draftMatch = parsed.pathname.match(/^\/api\/mail\/drafts\/([^/]+)$/);
    if (req.method === "GET" && draftMatch) {
      if (scopeError(res, identity, "draft")) return true;
      if (!ctx.store) throw new DraftStoreUnavailableError();
      const viewed = viewDraft(ctx.store, identity!, decodeURIComponent(draftMatch[1]), ctx.now());
      if (!viewed.draft) {
        json(res, viewed.status, {
          ok: false,
          error: viewed.status === 403 ? "mailbox_forbidden" : "not_found",
          message: viewed.status === 403 ? "你没有确认这只邮箱的权限" : "草稿不存在或服务已重启",
        });
        return true;
      }
      const ownerKey = identity?.userId ?? "system";
      json(res, 200, {
        draft: {
          ...draftPayload(
            viewed.draft,
            await mailboxAddress(ctx, ownerKey, requestProviders, viewed.draft.mailboxId),
          ),
          ownerEmail: userEmail(viewed.draft.owner),
        },
        canConfirm: canConfirm(identity!, viewed.draft),
        quota: quotaFor(ctx, viewed.draft.owner, viewed.draft.mailboxId),
        ruleWarnings: ruleWarnings(ctx, viewed.draft.owner, viewed.draft),
      });
      return true;
    }
    const rejectMatch = parsed.pathname.match(
      /^\/api\/mail\/drafts\/([^/]+)\/reject$/,
    );
    if (req.method === "POST" && rejectMatch) {
      if (scopeError(res, identity, "draft")) return true;
      if (!ctx.store) throw new DraftStoreUnavailableError();
      const draftId = decodeURIComponent(rejectMatch[1]);
      const viewed = viewDraft(ctx.store, identity!, draftId, ctx.now());
      if (!viewed.draft) {
        json(res, viewed.status, {
          ok: false,
          error: viewed.status === 403 ? "mailbox_forbidden" : "not_found",
          message: viewed.status === 403 ? "你没有确认这只邮箱的权限" : "草稿不存在",
        });
        return true;
      }
      if (viewed.draft.owner !== identity!.actor && (!sessionIdentity || hasBearerHeader)) {
        json(res, 403, { ok: false, error: "session_required" });
        return true;
      }
      const input = await body(req);
      const reason = typeof input.reason === "string" ? input.reason.trim() : "";
      if (reason && !isRejectReason(reason)) {
        json(res, 400, { ok: false, error: "invalid_reason", message: "拒绝原因码无效" });
        return true;
      }
      if (viewed.draft.owner !== identity!.actor && !isRejectReason(reason)) {
        json(res, 400, { ok: false, error: "reason_required", message: "拒绝需要原因码" });
        return true;
      }
      const outcome = ctx.store.rejectDraft(viewed.draft.owner, draftId, ctx.now(), reason || null);
      if (!outcome) {
        json(res, 404, { ok: false, error: "not_found", message: "草稿不存在" });
        return true;
      }
      if (outcome === "not-rejectable") {
        json(res, 400, {
          ok: false,
          error: "draft_not_rejectable",
          message: "草稿当前状态不可废弃",
        });
        return true;
      }
      auditRecord(ctx, identity!.actor, "draft_rejected", "reject_draft", {
        draftId,
        mailboxId: outcome.mailboxId,
        to: outcome.to,
        ...(reason ? { reason } : {}),
      });
      if (viewed.draft.status === "prepared") {
        publishDraftStatusEvent(ctx, "draft.rejected", outcome);
        enqueueOutboundWebhook(
          ctx,
          {
            event: "draft.rejected",
            at: ctx.now().toISOString(),
            actor: identity!.actor,
            draftId,
            mailboxId: outcome.mailboxId,
            ...(reason ? { reason } : {}),
          },
          viewed.draft.owner,
        );
      }
      json(res, 200, { ok: true, status: outcome.status, reason: outcome.rejectReason ?? null });
      return true;
    }
    const sendMatch = parsed.pathname.match(
      /^\/api\/mail\/drafts\/([^/]+)\/send$/,
    );
    if (req.method === "POST" && sendMatch) {
      if (!identity) {
        scopeError(res, identity, "send");
        return true;
      }
      if (!ctx.store) throw new DraftStoreUnavailableError();
      const draftId = decodeURIComponent(sendMatch[1]);
      const viewed = viewDraft(ctx.store, identity, draftId, ctx.now());
      if (!viewed.draft) {
        if (viewed.status === 404) {
          auditRecord(ctx, identity.actor, "send_rejected", "send", {
            draftId,
            reason: "not_found",
            outcome: "failed",
          });
        }
        json(res, viewed.status, {
          ok: false,
          error: viewed.status === 403 ? "mailbox_forbidden" : "not_found",
          message: viewed.status === 403 ? "你没有确认这只邮箱的权限" : "草稿不存在或服务已重启",
        });
        return true;
      }
      const viaSession =
        !!sessionIdentity && sessionIdentity.actor === identity.actor;
      const approver = viewed.draft.owner !== identity.actor;
      if (!viaSession && !approver && scopeError(res, identity, "send")) return true;
      if (approver && !viaSession) {
        json(res, 403, {
          ok: false,
          error: "mailbox_forbidden",
          message: "批准别人的草稿需要登录会话",
        });
        return true;
      }
      if (!canConfirm(identity, viewed.draft)) {
        json(res, 403, {
          ok: false,
          error: "mailbox_forbidden",
          message: "你没有确认这只邮箱的权限",
        });
        return true;
      }
      const confirmation = await body(req);
      if (confirmation.confirmed !== true) {
        json(res, 400, {
          ok: false,
          error: "confirmation_required",
          message: "请先核对草稿快照并明确确认发送",
        });
        return true;
      }
      const outcome = await executeSend(ctx, identity.actor, viewed.draft, requestProviders, {
        forceDryRun: confirmation.dryRun === true,
      });
      if (!outcome.ok) {
        const status =
          outcome.code === "quota_exceeded"
            ? 429
            : outcome.code === "send_in_progress" || outcome.code === "send_outcome_unknown"
              ? 409
              : outcome.code === "llm_review_unavailable"
                ? 503
                : outcome.code === "mailbox_forbidden"
                  ? 403
                  : 400;
        json(res, status, {
          ok: false,
          error: outcome.code,
          message: sendFailureMessage(outcome.code, outcome.message),
        });
        return true;
      }
      let sentMailboxId: string | undefined;
      try {
        const boxes = ctx.mailCache
          ? await ctx.mailCache.listMailboxes(identity.userId ?? "system", requestProviders)
          : await requestProviders.listMailboxes();
        const current = boxes.find((box) => box.id === viewed.draft?.mailboxId);
        sentMailboxId = boxes.find(
          (box) =>
            box.folderRole === "sent" &&
            (current?.connectionId
              ? box.connectionId === current.connectionId
              : box.address === current?.address),
        )?.id;
      } catch {
        sentMailboxId = undefined;
      }
      json(res, 200, {
        ...outcome.value,
        ...(sentMailboxId ? { sentMailboxId } : {}),
      });
      return true;
    }
    if (req.method === "POST" && parsed.pathname === "/api/mail/claims") {
      if (scopeError(res, identity, "read")) return true;
      const input = await body(req);
      json(res, 200, await claimInbox(ctx, identity!, input, requestProviders));
      return true;
    }
    const claimMatch = parsed.pathname.match(/^\/api\/mail\/claims\/([^/]+)\/complete$/);
    if (req.method === "POST" && claimMatch) {
      if (scopeError(res, identity, "read")) return true;
      const input = await body(req);
      json(res, 200, await completeInboxClaim(ctx, identity!, {
        ...input,
        claimId: decodeURIComponent(claimMatch[1]),
      }));
      return true;
    }
    if (req.method === "POST" && parsed.pathname === "/api/mail/calendar-replies") {
      if (scopeError(res, identity, "draft")) return true;
      const input = await body(req);
      const prepared = await prepareCalendarReply(ctx, identity!, input, requestProviders, "web");
      json(res, 201, prepared);
      return true;
    }
    json(res, 404, { ok: false, error: "not_found" });
    return true;
  } catch (error) {
    respondToRestError(res, error);
    return true;
  }
}

function serveWeb(req: IncomingMessage, res: ServerResponse): boolean {
  if (
    req.method !== "GET" ||
    !req.url ||
    req.url.startsWith("/api/") ||
    req.url === "/health" ||
    req.url === "/mcp"
  )
    return false;
  let requested: string;
  try {
    requested = decodeURIComponent(
      new URL(req.url, "http://localhost").pathname,
    );
  } catch (error) {
    if (error instanceof URIError ||
      (error instanceof TypeError && "code" in error && error.code === "ERR_INVALID_URL")) {
      json(res, 400, { ok: false, error: "invalid_request" });
      return true;
    }
    throw error;
  }
  const webRoot = resolve(process.cwd(), "web", "dist");
  let realWebRoot: string;
  try {
    realWebRoot = realpathSync(webRoot);
  } catch {
    return false;
  }
  const candidate =
    requested === "/"
      ? resolve(webRoot, "index.html")
      : resolve(webRoot, `.${requested}`);
  if (candidate !== webRoot && !candidate.startsWith(`${webRoot}${sep}`)) {
    json(res, 400, { ok: false, error: "invalid_path" });
    return true;
  }
  const insideRoot = (file: string): boolean =>
    file === realWebRoot || file.startsWith(`${realWebRoot}${sep}`);
  let file = candidate;
  const isStaticAsset =
    requested.startsWith("/assets/") ||
    requested.startsWith("/guide/") ||
    /\.(js|css|svg|png|webp|jpe?g|ico|map|woff2?)$/i.test(requested);
  if (existsSync(candidate)) {
    const realCandidate = realpathSync(candidate);
    if (!insideRoot(realCandidate)) {
      json(res, 400, { ok: false, error: "invalid_path" });
      return true;
    }
    if (!statSync(candidate).isFile()) {
      if (isStaticAsset) {
        json(res, 404, { ok: false, error: "not_found" });
        return true;
      }
      file = resolve(webRoot, "index.html");
    }
  } else {
    if (isStaticAsset) {
      json(res, 404, { ok: false, error: "not_found" });
      return true;
    }
    file = resolve(webRoot, "index.html");
  }
  if (file !== candidate || !existsSync(file)) {
    if (!existsSync(file)) return false;
    const realIndex = realpathSync(file);
    if (!insideRoot(realIndex)) {
      json(res, 400, { ok: false, error: "invalid_path" });
      return true;
    }
  }
  if (!statSync(file).isFile()) return false;
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".ico": "image/x-icon",
  };
  res.writeHead(200, {
    "content-type":
      types[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream",
  });
  res.end(readFileSync(file));
  return true;
}

function constantTimeSecretEqual(candidate: string, expected: string | undefined): boolean {
  if (!candidate || !expected) return false;
  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function auth(
  req: IncomingMessage,
): { actor: string; scopes: Set<Scope>; userId?: string; boundMailboxIds?: string[] } | null {
  const value = req.headers.authorization;
  if (!value?.startsWith("Bearer ")) return null;
  const token = value.slice(7);
  if (constantTimeSecretEqual(token, process.env.NX_INBOX_SEND_TOKEN))
    return { actor: "send-token", scopes: new Set(["read", "draft", "send"]) };
  if (constantTimeSecretEqual(token, process.env.NX_INBOX_API_TOKEN))
    return { actor: "reader-token", scopes: new Set(["read", "draft", "organize"]) };
  return null;
}

async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppContext,
): Promise<boolean> {
  if (req.url !== "/mcp" || req.method !== "POST")
    return json(res, 404, { ok: false, error: "not_found" }), true;
  const identity = auth(req) ?? accountBearerIdentity(req);
  if (!identity) return json(res, 401, { ok: false, error: "unauthorized" }), true;
  const requestProviders = accountProviders(
    req,
    ctx.providers,
    identity.userId,
    identity.boundMailboxIds,
  );
  try {
    const request = await body(req);
    let response: unknown;
    if (request.method === "initialize")
      response = {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "nx-inbox", version: "0.9.1" },
      };
    else if (request.method === "notifications/initialized")
      return res.writeHead(202).end(), true;
    else if (request.method === "tools/list")
      response = { tools: toolsForIdentity(identity) };
    else if (request.method === "tools/call") {
      const params =
        request.params &&
        typeof request.params === "object" &&
        !Array.isArray(request.params)
          ? (request.params as Record<string, unknown>)
          : {};
      const toolArguments =
        params.arguments &&
        typeof params.arguments === "object" &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      response = await callTool(ctx, String(params.name), toolArguments, identity, requestProviders);
    } else throw new Error(`method not found: ${request.method ?? ""}`);
    return json(res, 200, {
      jsonrpc: "2.0",
      id: request.id ?? null,
      result: response,
    }), true;
  } catch (error) {
    const message =
      error instanceof ToolError
        ? `${error.code}: ${error.message}`
        : error instanceof Error
          ? error.message
          : "internal error";
    return json(res, 200, {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32603,
        message,
        ...(error instanceof ToolError && error.details ? { data: error.details } : {}),
      },
    }), true;
  }
}

export interface AppDeps {
  now?: () => Date;
  providers?: ProviderRegistry;
  draftStore?: DraftStore | null;
  webhookStore?: WebhookStore | null;
  webhookDeliverOptions?: DeliverOptions;
  enableMailWatcher?: boolean;
  mailCache?: MailCache | null;
  auditSink?: AuditSink | null;
  smtpTransportFactory?: SmtpTransportFactory;
  mobilePushStore?: MobilePushStore | null;
  mobilePushFetch?: typeof fetch;
  mobilePushDeliverOptions?: MobilePushDeliverOptions;
  mobileEventHub?: MobileEventHub | null;
  mailWatcherOptions?: {
    enableImapIdle?: boolean;
    imapFallbackIntervalMs?: number;
    oauthPollIntervalMs?: number;
    idleFactory?: MailWatcherDeps["idleFactory"];
    onReady?: (watcher: MailWatcher) => void;
  };
  onExpiringScanReady?: (scanExpiring: () => Promise<number>) => void;
}

export async function createApp(deps: AppDeps = {}): Promise<Server> {
  const now = deps.now ?? (() => new Date());
  const providers = deps.providers ?? new ProviderRegistry();
  await guardConfigFileAtStartup();
  parseHourlyLimit(process.env.NX_INBOX_SEND_HOURLY_LIMIT);
  const auditBackend =
    deps.auditSink !== undefined
      ? { sink: deps.auditSink, log: null }
      : await openAuditBackend();
  const store =
    deps.draftStore !== undefined ? deps.draftStore : await openConfiguredDraftStore();
  const webhookStore =
    deps.webhookStore !== undefined ? deps.webhookStore : await openConfiguredWebhookStore();
  const mailCache =
    deps.mailCache !== undefined ? deps.mailCache : await openConfiguredMailCache(now);
  const mobilePushStore =
    deps.mobilePushStore !== undefined
      ? deps.mobilePushStore
      : await openConfiguredMobilePushStore();
  const mobilePushDeliverOptions: MobilePushDeliverOptions = {
    ...(deps.mobilePushDeliverOptions ?? {}),
    ...(deps.mobilePushFetch ? { fetchImpl: deps.mobilePushFetch } : {}),
  };
  const pendingWebhooks = new Set<Promise<void>>();
  const webhookAbort = new AbortController();
  let mailWatcher: MailWatcher | null = null;
  const mobileEventHub =
    deps.mobileEventHub !== undefined
      ? deps.mobileEventHub
      : new MobileEventHub({
          now,
          onConnectionsChanged: () => mailWatcher?.syncWatchers(),
        });
  const mobilePushDispatcher = mobilePushStore
    ? new MobilePushDispatcher({
        store: mobilePushStore,
        now,
        deliverOptions: mobilePushDeliverOptions,
      })
    : null;
  mailWatcher =
    webhookStore && deps.enableMailWatcher
      ? new MailWatcher({
          store: webhookStore,
          loadTargets: () => {
            const hooksByUser = webhookStore.listUsersWithActiveMailReceived();
            const pushUsers = new Set(mobilePushStore?.listUsersWithEvent("mail.received") ?? []);
            const sseUsers = new Set(mobileEventHub?.listConnectedUserIds() ?? []);
            const unionUsers = new Set([...hooksByUser.keys(), ...pushUsers, ...sseUsers]);
            const deliveryUsers = new Set([...pushUsers, ...sseUsers]);
            return watchableConnectionsForUsers(unionUsers, {
              webhooksByUser: hooksByUser,
              pushUserIds: deliveryUsers,
            });
          },
          deliverOptions: deps.webhookDeliverOptions,
          enableImapIdle: deps.mailWatcherOptions?.enableImapIdle,
          imapFallbackIntervalMs: deps.mailWatcherOptions?.imapFallbackIntervalMs,
          oauthPollIntervalMs: deps.mailWatcherOptions?.oauthPollIntervalMs,
          idleFactory: deps.mailWatcherOptions?.idleFactory,
          onNewMail: async (conn, newMessages) => {
            mailCache?.notifyNewMail(conn.userId, conn.connectionId, conn.provider);
            const subscribers = conn.pushUserIds ?? [];
            if (!subscribers.length) return;
            const connectedSseUsers = new Set(mobileEventHub?.listConnectedUserIds() ?? []);
            const activePushUsers = new Set(
              mobilePushStore?.listUsersWithEvent("mail.received") ?? [],
            );
            const sseTargets = subscribers.filter((uid) => connectedSseUsers.has(uid));
            const pushTargets = subscribers.filter((uid) => activePushUsers.has(uid));
            if (!sseTargets.length && !pushTargets.length) return;
            let deletedAny = false;
            for (const msg of newMessages) {
              const at = now().toISOString();
              for (const uid of sseTargets) {
                mobileEventHub?.publish(uid, "mail.received", {
                  resourceId: msg.id,
                  mailboxId: msg.mailboxId,
                  at,
                });
              }
              if (mobilePushDispatcher && pushTargets.length > 0) {
                const results = await mobilePushDispatcher.dispatchToUsers(
                  pushTargets,
                  "mail.received",
                  { resourceId: msg.id },
                );
                if (results.some((r) => r.deleted)) {
                  deletedAny = true;
                }
              }
            }
            if (deletedAny) {
              queueMicrotask(() => mailWatcher?.syncWatchers());
            }
          },
          now,
        })
      : null;
  if (mailWatcher) {
    deps.mailWatcherOptions?.onReady?.(mailWatcher);
  }
  const ctx: AppContext = {
    now,
    providers,
    store,
    webhookStore,
    webhookDeliverOptions: deps.webhookDeliverOptions,
    pendingWebhooks,
    webhookAbort,
    closing: false,
    mobilePushStore,
    mobilePushDispatcher,
    mobilePushDeliverOptions,
    mobileEventHub,
    mailWatcher,
    mailCache,
    sendGuard: store
      ? new SendGuard({
          now,
          dryRun: () => effectiveDryRun(),
          hourlyLimit: () => parseHourlyLimit(process.env.NX_INBOX_SEND_HOURLY_LIMIT),
          store,
          audit: (actor, action, metadata) =>
            auditRecord(ctx, actor, action, "send", metadata),
        })
      : null,
    smtpTransportFactory: deps.smtpTransportFactory,
    auditLog: auditBackend.log,
    audit: (record) => auditBackend.sink?.(record),
  };
  const unsubscribeMailboxChanges = registerMailboxChangeListener((event) => {
    mailWatcher?.syncWatchers();
    if (!mailCache) return;
    mailCache.invalidateConnection(event.connectionId);
    if ((event.action === "connected" || event.action === "enabled") && event.status === "connected") {
      const provider = providerForUserConnection(event.userId, event.connectionId);
      if (provider) mailCache.warmConnection(event.userId, event.connectionId, provider);
    }
  });
  const unsubscribeMailboxGrantChanges = registerMailboxGrantChangedListener((event) => {
    mailCache?.invalidateUserConnection(event.userId, event.mailboxId);
    mailWatcher?.syncWatchers();
  });
  const unsubscribeSessionRevoked = registerSessionRevokedListener((event) => {
    if (event.all) {
      mobileEventHub?.disconnectUser(event.userId);
    } else if (event.tokenHash) {
      mobileEventHub?.disconnectSession(event.tokenHash);
    }
    if (!mobilePushStore) return;
    const removed = event.all
      ? mobilePushStore.deleteByUser(event.userId) > 0
      : event.tokenHash
        ? mobilePushStore.deleteBySessionHash(event.tokenHash)
        : false;
    if (removed) {
      mailWatcher?.syncWatchers();
    }
  });
  const unsubscribeSessionRotated = registerSessionRotatedListener((event) => {
    mobilePushStore?.rotateSessionHash(event.oldTokenHash, event.newTokenHash);
    mobileEventHub?.rotateSessionHash(event.oldTokenHash, event.newTokenHash);
  });
  const scanExpiringDrafts = async (): Promise<number> => {
    if (!store) return 0;
    const expiring = store.claimExpiringDrafts(now(), 5 * 60 * 1000);
    if (!expiring.length) return 0;
    const at = now().toISOString();
    for (const draft of expiring) {
      const recipients = new Set<string>(
        approvalRecipientsForMailbox(draft.mailboxId, ""),
      );
      if (draft.owner) recipients.add(draft.owner);
      const userIds = [...recipients];
      for (const uid of userIds) {
        mobileEventHub?.publish(uid, "draft.expiring", {
          resourceId: draft.id,
          mailboxId: draft.mailboxId,
          expiresAt: draft.expiresAt,
          at,
        });
      }
      if (mobilePushDispatcher) {
        try {
          await mobilePushDispatcher.dispatchToUsers(userIds, "draft.expiring", {
            resourceId: draft.id,
            expiresAt: draft.expiresAt,
          });
        } catch {
        }
      }
    }
    return expiring.length;
  };
  deps.onExpiringScanReady?.(scanExpiringDrafts);
  const expiringTimer = store
    ? setInterval(() => {
        void scanExpiringDrafts().catch(() => undefined);
      }, 60_000)
    : null;
  expiringTimer?.unref?.();
  mailWatcher?.start();
  const server = createServer((req, res) => {
    void handleRequest(req, res, ctx).catch((error: unknown) => {
      handleRequestError(error, res);
    });
  });
  const originalClose = server.close.bind(server);
  server.close = ((cb?: (err?: Error) => void) => {
    mobileEventHub?.closeAll();
    return originalClose(cb);
  }) as Server["close"];
  let closedResources = false;
  server.on("close", () => {
    if (closedResources) return;
    closedResources = true;
    ctx.closing = true;
    webhookAbort.abort();
    unsubscribeMailboxChanges();
    unsubscribeMailboxGrantChanges();
    unsubscribeSessionRevoked();
    unsubscribeSessionRotated();
    if (expiringTimer) clearInterval(expiringTimer);
    mailWatcher?.stop();
    mobileEventHub?.closeAll();
    if (deps.mailCache === undefined) {
      mailCache?.close();
    }
    if (deps.mobilePushStore === undefined) {
      mobilePushStore?.close();
    }
    if (deps.draftStore === undefined) {
      store?.close();
    }
    if (deps.webhookStore === undefined) {
      webhookStore?.close();
    }
    if (deps.auditSink === undefined) {
      auditBackend.log?.close();
    }
    closeClaimStore();
    claimStorePromise = undefined;
    claimStorePath = undefined;
  });
  return server;
}

function handleRequestError(error: unknown, res: ServerResponse): void {
  if (error instanceof PayloadTooLargeError) {
    if (!res.headersSent) json(res, 413, { ok: false, error: error.code, message: error.message });
    else res.destroy();
    return;
  }
  if (error instanceof URIError || error instanceof SyntaxError ||
    (error instanceof TypeError && "code" in error && error.code === "ERR_INVALID_URL")) {
    if (!res.headersSent) json(res, 400, { ok: false, error: "invalid_request" });
    else res.destroy();
    return;
  }
  console.error("HTTP request failed", error);
  if (!res.headersSent) json(res, 500, { ok: false, error: "internal_error" });
  else res.destroy();
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppContext,
): Promise<void> {
  try {
    applySecurityHeaders(res);
    if (req.url) {
      const requestUrl = new URL(req.url, "http://localhost");
      if (
        publicBase &&
        (requestUrl.pathname === publicBase ||
          requestUrl.pathname.startsWith(`${publicBase}/`))
      ) {
        requestUrl.pathname = requestUrl.pathname.slice(publicBase.length) || "/";
        req.url = `${requestUrl.pathname}${requestUrl.search}`;
      }
    }
    if (req.method === "GET" && req.url?.split("?")[0] === "/health")
      return void json(res, 200, {
        ok: true,
        service: "nx-inbox",
        version: "0.9.1",
        publicBase,
        mobileApiVersion: 1,
      });
    if (await accountRoutes(req, res, ctx.providers)) return;
    if (await rest(req, res, ctx)) return;
    if (serveWeb(req, res)) return;
    await handleMcp(req, res, ctx);
  } catch (error) {
    handleRequestError(error, res);
  }
}

function isDirectlyInvoked(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectlyInvoked()) {
  void Promise.all([initializeAccounts()])
    .then(async () => {
      const server = await createApp({ enableMailWatcher: true });
      server.listen(port, "0.0.0.0", () =>
        console.log(`nx-inbox listening on 0.0.0.0:${port}`),
      );
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
