import { allowlistRejection, type AllowlistPolicy } from "./access-policy.js";
import type { BeginSendOutcome, DraftSnapshot, SendChecks } from "./draft-store.js";
import {
  attachmentClaimCode,
  contentRuleCode,
  DUPLICATE_WINDOW_MS,
  OUTBOUND_RULE_MESSAGES,
} from "./outbound-rules.js";
import type { OutgoingAttachment, OutgoingMail, SendTarget, SmtpTransport } from "./providers.js";

export type { BeginSendOutcome } from "./draft-store.js";

export type SendGuardStore = {
  beginSend(owner: string, draftId: string, now: Date, checks: SendChecks): BeginSendOutcome;
  completeSend(
    owner: string,
    draftId: string,
    providerMessageId: string,
    now: Date,
  ): void;
  abortSend(owner: string, draftId: string): void;
  markSendUnknown(owner: string, draftId: string, now: Date): void;
  sentProviderMessageId(owner: string, draftId: string): string | null;
  submissionsSince(owner: string, since: Date): number;
  submissionsSinceMailbox?(mailboxKey: string, since: Date): number;
  hasRecentExactDuplicate(owner: string, draftId: string, since: Date): boolean;
};

export type SendGuardAudit = (
  actor: string,
  action: string,
  metadata: Record<string, unknown>,
) => void;

export type SendGuardDeps = {
  now: () => Date;
  dryRun: () => boolean;
  hourlyLimit: () => number;
  store: SendGuardStore;
  audit: SendGuardAudit;
};

export type MailboxQuotaOverride = {
  hourlyLimit: number;
  key: string;
};

export type ReviewOnTopicResult = boolean | "ok" | "skip" | "off_topic" | "unavailable";

export type SendGuardInput = {
  owner: string;
  actor?: string;
  draft: DraftSnapshot;
  snapshotFrom: string;
  target: SendTarget | null;
  transport: SmtpTransport | null;
  allowlist?: AllowlistPolicy;
  mailboxQuota?: MailboxQuotaOverride;
  forceDryRun?: boolean;
  reviewOnTopic?: () => Promise<ReviewOnTopicResult>;
  reviewFailOpen?: boolean;
};

export type SubmitOutcome =
  | { kind: "dry-run" }
  | { kind: "sent"; providerMessageId: string }
  | { kind: "already-sent"; providerMessageId: string }
  | { kind: "in-progress" }
  | { kind: "send-unknown" }
  | { kind: "rejected"; code: string; message: string };

const QUOTA_WINDOW_MS = 60 * 60 * 1000;

const DEFINITE_PRE_SUBMIT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EDNS",
  "ETLS",
  "EREQUIRETLS",
  "EAUTH",
  "EENVELOPE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
]);

const DEFINITE_PRE_SUBMIT_SMTP_COMMANDS = new Set([
  "EHLO",
  "HELO",
  "STARTTLS",
  "AUTH",
  "MAIL FROM",
  "RCPT TO",
]);

export function isDefinitePreSubmitError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    definiteNotSent?: unknown;
    code?: unknown;
    originalCode?: unknown;
    command?: unknown;
    responseCode?: unknown;
    cause?: unknown;
  };
  if (record.definiteNotSent === true) return true;
  if (typeof record.code === "string" && DEFINITE_PRE_SUBMIT_CODES.has(record.code)) {
    return true;
  }
  if (
    typeof record.originalCode === "string" &&
    DEFINITE_PRE_SUBMIT_CODES.has(record.originalCode)
  ) {
    return true;
  }
  if (typeof record.command === "string") {
    const cmd = record.command.toUpperCase();
    if (DEFINITE_PRE_SUBMIT_SMTP_COMMANDS.has(cmd) || cmd.startsWith("AUTH ")) {
      return true;
    }
  }
  if (
    typeof record.responseCode === "number" &&
    record.responseCode >= 400 &&
    record.responseCode < 600
  ) {
    return true;
  }
  if (record.cause && typeof record.cause === "object") {
    const cause = record.cause as {
      code?: unknown;
      originalCode?: unknown;
      definiteNotSent?: unknown;
    };
    if (cause.definiteNotSent === true) return true;
    if (typeof cause.code === "string" && DEFINITE_PRE_SUBMIT_CODES.has(cause.code)) {
      return true;
    }
    if (
      typeof cause.originalCode === "string" &&
      DEFINITE_PRE_SUBMIT_CODES.has(cause.originalCode)
    ) {
      return true;
    }
  }
  return false;
}

export function parseHourlyLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 20;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      "NX_INBOX_SEND_HOURLY_LIMIT must be a non-negative integer",
    );
  }
  return value;
}

export class SendGuard {
  private readonly deps: SendGuardDeps;

  constructor(deps: SendGuardDeps) {
    this.deps = deps;
  }

  async submit(input: SendGuardInput): Promise<SubmitOutcome> {
    const { owner, draft, snapshotFrom, target, transport } = input;
    const actor = input.actor ?? owner;
    const draftId = draft.id;
    if (draft.status === "sent") {
      const providerMessageId = this.deps.store.sentProviderMessageId(
        owner,
        draftId,
      );
      return { kind: "already-sent", providerMessageId: providerMessageId ?? "" };
    }
    if (draft.status === "sending") {
      return { kind: "in-progress" };
    }
    if (draft.status === "send_unknown") {
      return { kind: "send-unknown" };
    }
    if (draft.status !== "prepared") {
      return {
        kind: "rejected",
        code: "draft_not_sendable",
        message:
          draft.status === "expired" ? "draft expired" : "draft is not sendable",
      };
    }
    const blocked = this.outboundRule(actor, owner, draft);
    if (blocked) return blocked;
    const allowlistCode = allowlistRejection(
      [...draft.to, ...draft.cc, ...draft.bcc],
      input.allowlist,
    );
    if (allowlistCode) {
      return this.reject(actor, draft, allowlistCode, "收件人不在允许名单内，未提交");
    }
    if (input.reviewOnTopic) {
      const verdict = await input.reviewOnTopic();
      if (verdict === false || verdict === "off_topic") {
        return this.reject(actor, draft, "llm_off_topic", "出站审校认为这封回信答非所问，未提交");
      }
      if (verdict === "unavailable" && !input.reviewFailOpen) {
        return this.reject(
          actor,
          draft,
          "llm_review_unavailable",
          "出站审校服务当前不可用，已暂停提交，请稍后重试",
        );
      }
    }
    if (this.deps.dryRun() || input.forceDryRun === true) {
      this.audit("send_dry_run", actor, draft, {});
      return { kind: "dry-run" };
    }
    if (!target) {
      return this.reject(actor, draft, "unknown_mailbox", "未找到该草稿对应的邮箱连接");
    }
    if (target.kind === "stub") {
      return this.reject(
        actor,
        draft,
        "stub_mailbox",
        "示例邮箱不能发送",
      );
    }
    if (target.kind === "unconfigured") {
      return this.reject(
        actor,
        draft,
        "smtp_not_configured",
        "该邮箱连接未保存 SMTP 主机，无法真实发送",
      );
    }
    const fromSnapshot = snapshotFrom.trim().toLowerCase();
    const fromTarget = target.from.trim().toLowerCase();
    const fromInvalid =
      fromTarget.endsWith(".invalid") || fromSnapshot.endsWith(".invalid");
    if (fromInvalid || fromSnapshot !== fromTarget) {
      return this.reject(
        actor,
        draft,
        "from_mismatch",
        "发件人与该邮箱连接已授权的身份不一致",
      );
    }
    const since = new Date(this.deps.now().getTime() - QUOTA_WINDOW_MS);
    const limit = input.mailboxQuota ? input.mailboxQuota.hourlyLimit : this.deps.hourlyLimit();
    const begin = this.deps.store.beginSend(owner, draftId, this.deps.now(), {
      duplicateSince: new Date(this.deps.now().getTime() - DUPLICATE_WINDOW_MS),
      quotaSince: since,
      hourlyLimit: limit,
      ...(input.mailboxQuota ? { mailboxKey: input.mailboxQuota.key } : {}),
    });
    if (begin?.kind === "duplicate") {
      return this.reject(actor, draft, "duplicate", OUTBOUND_RULE_MESSAGES.duplicate);
    }
    if (begin?.kind === "quota-exceeded") {
      return this.reject(actor, draft, "quota_exceeded", "发送配额已用尽，请稍后再试");
    }
    if (begin === null) {
      return {
        kind: "rejected",
        code: "draft_not_sendable",
        message: "draft is not sendable",
      };
    }
    if (begin.kind === "already-sent") {
      return { kind: "already-sent", providerMessageId: begin.providerMessageId };
    }
    if (begin.kind === "in-progress") {
      return { kind: "in-progress" };
    }
    if (begin.kind === "send-unknown") {
      return { kind: "send-unknown" };
    }
    if (begin.kind !== "begin") {
      return {
        kind: "rejected",
        code: "draft_not_sendable",
        message: "draft expired",
      };
    }
    if (!transport) {
      this.deps.store.abortSend(owner, draftId);
      return this.reject(
        actor,
        draft,
        "smtp_not_configured",
        "该邮箱连接未保存 SMTP 主机，无法真实发送",
      );
    }
    const attachments: OutgoingAttachment[] = (draft.attachments ?? []).map((attachment) => ({
      filename: attachment.name,
      contentType: attachment.contentType,
      content: Buffer.from(attachment.contentBase64, "base64"),
    }));
    const mail: OutgoingMail = {
      from: target.from,
      to: draft.to,
      cc: draft.cc,
      bcc: draft.bcc,
      subject: draft.subject,
      text: draft.text,
      ...(draft.icalendar ? { icalendar: draft.icalendar } : {}),
      ...(draft.replyToMessageId ? { replyToMessageId: draft.replyToMessageId } : {}),
      ...(draft.replyInReplyTo ? { inReplyTo: draft.replyInReplyTo } : {}),
      ...(draft.replyReferences?.length ? { references: draft.replyReferences } : {}),
      ...(draft.replyThreadId ? { threadId: draft.replyThreadId } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
    let result: { providerMessageId: string };
    try {
      result = await transport(mail);
    } catch (error) {
      if (isDefinitePreSubmitError(error)) {
        this.deps.store.abortSend(owner, draftId);
        return this.reject(
          actor,
          draft,
          "send_failed",
          "SMTP 提交失败，草稿已恢复待确认状态，可以重新确认",
        );
      }
      this.deps.store.markSendUnknown(owner, draftId, this.deps.now());
      this.audit("send_rejected", actor, draft, {
        outcome: "unknown",
        reason: "send_outcome_unknown",
      });
      return { kind: "send-unknown" };
    }
    this.deps.store.completeSend(
      owner,
      draftId,
      result.providerMessageId,
      this.deps.now(),
    );
    this.audit("send_submitted", actor, draft, { outcome: "ok" });
    return { kind: "sent", providerMessageId: result.providerMessageId };
  }

  private outboundRule(actor: string, owner: string, draft: DraftSnapshot): SubmitOutcome | null {
    const code = contentRuleCode(draft);
    if (code) return this.reject(actor, draft, code, OUTBOUND_RULE_MESSAGES[code]);
    const claimed = attachmentClaimCode({
      subject: draft.subject,
      text: draft.text,
      attachmentCount: draft.attachments?.length ?? 0,
    });
    if (claimed) return this.reject(actor, draft, claimed, OUTBOUND_RULE_MESSAGES[claimed]);
    const since = new Date(this.deps.now().getTime() - DUPLICATE_WINDOW_MS);
    if (this.deps.store.hasRecentExactDuplicate(owner, draft.id, since)) {
      return this.reject(actor, draft, "duplicate", OUTBOUND_RULE_MESSAGES.duplicate);
    }
    return null;
  }

  private audit(
    action: "send_dry_run" | "send_submitted" | "send_rejected",
    actor: string,
    draft: DraftSnapshot,
    extra: Record<string, unknown>,
  ): void {
    this.deps.audit(actor, action, {
      draftId: draft.id,
      mailboxId: draft.mailboxId,
      to: draft.to,
      ...extra,
    });
  }

  private reject(
    actor: string,
    draft: DraftSnapshot,
    code: string,
    message: string,
  ): SubmitOutcome {
    const reason = code === "quota_exceeded" ? "quota" : code;
    this.audit("send_rejected", actor, draft, {
      outcome: "failed",
      reason,
    });
    return { kind: "rejected", code, message };
  }
}
